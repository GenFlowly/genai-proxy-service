import json
import os
import boto3
import logging
from typing import Dict, Any
from encoding_library.processors.processor_factory import ProcessorFactory
from services.authorization_service import AuthorizationService
from encoding_library.models.memory_request_internal_state import MemoryRequestInternalState
from encoding_library.observability import count, describe_error, request_id_from_lambda_event, set_request_id, setup_logging, track
from handlers.http_metrics import track_http_status

# Trigger build - separated ECR repos

from services.content_logging import LOG_USER_CONTENT, default_log_level
from services.content_source import is_source_backed, to_pointer_state
from services.embedding_models import require_accepted_model
from services.server_messages import DATA_TYPE_NOT_ACCEPTED, Refused

setup_logging("encoding-server", level=default_log_level())
logger = logging.getLogger()

# We initialize these inside the handler to prevent INIT phase credential timeouts 
# if the environment is missing AWS_REGION.
sqs = None
QUEUE_URL = os.environ.get('QUEUE_URL')

auth_service = None

# LAMBDA 1
@track("ingest_notes")
@track_http_status("ingest_notes")
def handler(event: Dict[str, Any], context: Any) -> Dict[str, Any]:
    """
    First lambda in encoding server
    Ingestion Lambda -
    1. Authorizes request
    1. Receives List of MemoryRequest from API Gateway
    2. Validates the request
    3. Wraps it in Internal Memory Request
    4. Sends to SQS.
    
    Supports both single object and batch (array) of objects.
    Uses ProcessorFactory to handle the source-backed data types.
    """
    try:
        # Adopt the caller's X-Request-Id (or mint one) and carry it through
        # SQS/Step Functions via the state payload for end-to-end correlation
        request_id = set_request_id(request_id_from_lambda_event(event))
        # The raw event carries the user's content and the Authorization
        # header — full dump is dev-only; production logs the shape.
        if LOG_USER_CONTENT:
            logger.info(f"Received event: {json.dumps(event)}")
        else:
            logger.info("Received event — keys=%s", sorted(event.keys()))
        
        # Initialize AWS clients inside the handler so they don't block the INIT phase
        global sqs, auth_service
        if sqs is None:
            region = os.environ.get('AWS_REGION', 'us-east-1')
            sqs = boto3.client('sqs', region_name=region)
        if auth_service is None:
            # AuthorizationService also initializes DynamoDB, so it must be delayed as well
            auth_service = AuthorizationService()
            
        # 1. Authorization Check: Verify user exists in DynamoDB and get customerId
        is_authorized, customer_id, error_response = auth_service.verify_user(event)
        if not is_authorized:
            return error_response
        
        # 2. Process Data
        
        # Extract body from API Gateway event
        if 'body' in event:
            if isinstance(event['body'], str):
                body = json.loads(event['body'])
            else:
                body = event['body']
        else:
            body = event
        
        # Check if body is an array (batch) or single object
        is_batch = isinstance(body, list)
        items_to_process = body if is_batch else [body]
        
        logger.info(f"Processing {'batch' if is_batch else 'single'} request with {len(items_to_process)} item(s)")
        
        # Process each item
        processed_count = 0
        failed_count = 0
        errors = []
        sqs_message_ids = []
        refusal_codes = []
        
        for idx, item_data in enumerate(items_to_process):
            item_data_type = item_data.get('dataType', item_data.get('data_type', 'NOTE')) \
                if isinstance(item_data, dict) else 'NOTE'
            try:
                if not all(k in item_data for k in ('client', 'data')):
                    raise ValueError(f"Payload must contain 'client' and 'data'. Got keys: {list(item_data.keys())}")
                # Messages carry keys only, so only types whose text reloads
                # from a source table may enter the pipeline.
                if not isinstance(item_data_type, str) or not is_source_backed(item_data_type):
                    raise Refused(DATA_TYPE_NOT_ACCEPTED, "This data type is not indexed")
                require_accepted_model(
                    item_data.get('modelType', item_data.get('model_type')),
                    item_data.get('modelName', item_data.get('model_name')),
                )

                # Build typed internal state directly from the envelope — no flattening
                # Accept both camelCase (MemoryRequest aliases) and snake_case keys.
                # dataType comes from the payload (the proxy already sends it):
                # NOTE for /encode-notes, MEMORY for /encode-memories — both
                # routes share this handler.
                internal_state = MemoryRequestInternalState(
                    data_type=item_data.get('dataType', item_data.get('data_type', 'NOTE')),
                    customer_id=customer_id,
                    client=item_data['client'],
                    raw_data=item_data['data'],
                    model_type=item_data.get('modelType', item_data.get('model_type')),
                    model_name=item_data.get('modelName', item_data.get('model_name')),
                    chunking_type=item_data.get('chunkingType', item_data.get('chunking_type')),
                    chunking_technique=item_data.get('chunkingTechnique', item_data.get('chunking_technique')),
                    chunk_size=item_data.get('chunkSize', item_data.get('chunk_size')),
                    chunk_overlap=item_data.get('chunkOverlap', item_data.get('chunk_overlap')),
                    request_id=request_id,
                )

                # Get appropriate processor from the typed state
                processor = ProcessorFactory.get_processor(internal_state)

                # Validate via typed state
                processor.validate(internal_state)

                # Convert to SQS message format. The message carries the item's
                # keys only; the pipeline reloads its text from the source table.
                message_body, message_attributes = processor.to_sqs_message(internal_state)
                message_body = json.dumps(to_pointer_state(json.loads(message_body)))

                # Send to SQS
                response = sqs.send_message(
                    QueueUrl=QUEUE_URL,
                    MessageBody=message_body,
                    MessageAttributes=message_attributes
                )

                sqs_message_ids.append(response['MessageId'])
                processed_count += 1
                count("ingest_item_total", status="ok", data_type=item_data_type)

            except Refused as refused:
                logger.warning(f"Item {idx}: refused: {refused.code}")
                errors.append(f"Item {idx}: {refused.code}: {refused}")
                refusal_codes.append(refused.code)
                failed_count += 1
                count("ingest_item_total", status="refused", data_type=item_data_type)
            except ValueError as ve:
                # The answer tells the sender what is wrong with their item; the log has no word of it.
                logger.error(f"Item {idx}: Validation error: {describe_error(ve)}")
                errors.append(f"Item {idx}: Validation error: {str(ve)}")
                failed_count += 1
                count("ingest_item_total", status="validation_error", data_type=item_data_type)
            except Exception as e:
                logger.error(f"Item {idx}: Error processing: {describe_error(e)}", exc_info=True)
                errors.append(f"Item {idx}: Error processing: {str(e)}")
                failed_count += 1
                count("ingest_item_total", status="error", data_type=item_data_type)

        
        # Return appropriate response
        if failed_count > 0 and processed_count == 0:
            body = {
                'error': 'All items failed validation/processing',
                'processed': processed_count,
                'failed': failed_count,
                'errors': errors
            }
            # The code every item was refused with, when they share one.
            if len(refusal_codes) == failed_count and len(set(refusal_codes)) == 1:
                body['code'] = refusal_codes[0]
            return {
                'statusCode': 400,
                'headers': {
                    'Content-Type': 'application/json'
                },
                'body': json.dumps(body)
            }
        
        # At least some succeeded
        return {
            'statusCode': 202,
            'headers': {
                'Content-Type': 'application/json'
            },
            'body': json.dumps({
                'message': f'Processed {processed_count} item(s) for ingestion',
                'processed': processed_count,
                'failed': failed_count,
                'sqsMessageIds': sqs_message_ids,
                'errors': errors if errors else None
            })
        }
        
    except json.JSONDecodeError as e:
        logger.error(f"Invalid JSON in request body: {describe_error(e)}")
        return {
            'statusCode': 400,
            'headers': {
                'Content-Type': 'application/json'
            },
            'body': json.dumps({
                'error': 'Invalid JSON format'
            })
        }
    
    except Exception as e:
        logger.error(f"Error processing request: {describe_error(e)}", exc_info=True)
        return {
            'statusCode': 500,
            'headers': {
                'Content-Type': 'application/json'
            },
            'body': json.dumps({
                'error': 'Internal server error'
            })
        }
