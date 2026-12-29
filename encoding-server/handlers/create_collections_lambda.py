import json
import logging
from typing import Dict, Any

from encoding_library.processors.processor_factory import ProcessorFactory
from encoding_library.models.memory_request_internal_state import MemoryRequestInternalState
from encoding_library.utils.vector_db import VectorDBNotConfigured, ensure_collection, get_milvus_client, is_platform_client
from encoding_library.utils.model_registry import (
    resolve_model,
    get_embedding_dimension,
    build_collection_description,
)
from services.authorization_service import AuthorizationService
from encoding_library.observability import describe_error, request_id_from_lambda_event, set_request_id, setup_logging, track
from handlers.http_metrics import track_http_status

from services.content_logging import LOG_USER_CONTENT, default_log_level
from services import vector_db_endpoints
from services.embedding_models import require_accepted_model, require_registry_model
from services.server_messages import VECTOR_DB_FULL, Refused

setup_logging("encoding-server", level=default_log_level())
logger = logging.getLogger()
# Before any connection to a customer's own vector DB (services/vector_db_endpoints.py).
vector_db_endpoints.install()

auth_service = None

# The kinds of text that get a collection; parts are stored in the
# instructions' one. A database without room for all of them gets the first ones.
COLLECTION_DATA_TYPES = ('MEMORY', 'CONVERSATION', 'INSTRUCTION')

# The code of pymilvus's MilvusException for "exceeded the limit number of
# collections": the database's plan or setting allows no more of them.
MILVUS_COLLECTION_LIMIT_REACHED = 102

@track("create_collections")
@track_http_status("create_collections")
def handler(event: Dict[str, Any], context: Any) -> Dict[str, Any]:
    """
    Lambda ensuring the SHARED per-data-type collections exist for the
    requested embedding model. Called on customer onboarding/login (from
    genai-proxy-server); the first caller creates them, everyone after gets
    already_existed. Tenancy lives in each row's customer_id partition key,
    not in per-customer collections.

    A customer's own database without room for every kind keeps and gets those
    that fit; the answer is then 409 VECTOR_DB_FULL, which a repeat can't mend.
    """
    try:
        set_request_id(request_id_from_lambda_event(event))
        # The raw event carries the Authorization header — full dump is
        # dev-only; production logs the shape.
        if LOG_USER_CONTENT:
            logger.info(f"Received create collections request: {json.dumps(event)}")
        else:
            logger.info("Received create collections request — keys=%s", sorted(event.keys()))
        
        global auth_service
        if auth_service is None:
            auth_service = AuthorizationService()
            
        # 1. Authorization Check: Verify user exists in DynamoDB and get customerId
        is_authorized, customer_id, error_response = auth_service.verify_user(event)
        if not is_authorized:
            return error_response
            
        logger.info(f"Authorized customer: {customer_id}. Proceeding to create collections.")
        
        # Connect to Milvus for this customer. Onboarding never assigns a
        # platform cluster: a PAYGO customer gets one on first use.
        milvus_client = get_milvus_client(customer_id, assign=False)
        
        # We need to extract the model_name from the request body if provided, otherwise fallback
        body = {}
        if 'body' in event and event['body']:
            if isinstance(event['body'], str):
                try:
                    body = json.loads(event['body'])
                except json.JSONDecodeError:
                    pass
            else:
                body = event['body']
                
        # Accept both camelCase (MemoryRequest aliases) and snake_case keys
        model_type, model_name = resolve_model(
            body.get('modelType', body.get('model_type')),
            body.get('modelName', body.get('model_name')),
        )

        # A platform cluster's shared collections are every tenant's: only a
        # registry model defines one, at the registry's dimension. A
        # customer's own cluster: explicit request override -> registry -> probe,
        # for a model an encode would accept (the probe never loads another).
        require_accepted_model(model_type, model_name)
        if is_platform_client(milvus_client):
            dim = require_registry_model(model_type, model_name)
        else:
            dim = get_embedding_dimension(model_type, model_name, body.get('dimension'))

        # Model metadata stored on the collection so consumers (e.g. retrieval)
        # can discover the embedding model instead of parsing collection names
        description = build_collection_description(model_type, model_name, dim)

        logger.info(f"Creating collections for model_type={model_type} model_name={model_name} dim={dim}")

        created_collections = []
        already_existed = []
        no_room = []

        for data_type in COLLECTION_DATA_TYPES:
            # Create a dummy state just to resolve the correct processor and schema
            dummy_state = MemoryRequestInternalState(
                data_type=data_type,
                customer_id=customer_id,
                client='onboarding',
                raw_data={},
                model_type=model_type,
                model_name=model_name
            )

            processor = ProcessorFactory.get_processor(dummy_state)
            collection_name = processor.get_collection_name(dummy_state)

            schema, index_params = processor.get_collection_schema(dim=dim, description=description)
            try:
                is_new = ensure_collection(milvus_client, collection_name, schema, index_params)
            except Exception as e:
                # A full platform cluster is ours to enlarge: an error, not the customer's 409.
                if getattr(e, 'code', None) != MILVUS_COLLECTION_LIMIT_REACHED or is_platform_client(milvus_client):
                    raise
                logger.warning(f"No room in the vector database for the {data_type} collection")
                no_room.append(data_type)
                continue
            if is_new:
                logger.info(f"Successfully created '{collection_name}'.")
                created_collections.append(collection_name)
            else:
                logger.info(f"Collection '{collection_name}' already exists.")
                already_existed.append(collection_name)

        if no_room:
            return {
                'statusCode': 409,
                'headers': {
                    'Content-Type': 'application/json'
                },
                'body': json.dumps({
                    'error': 'The vector database has no room for more collections',
                    'code': VECTOR_DB_FULL,
                    'created': created_collections,
                    'already_existed': already_existed,
                    'no_room': no_room
                })
            }

        return {
            'statusCode': 200,
            'headers': {
                'Content-Type': 'application/json'
            },
            'body': json.dumps({
                'message': 'Collection creation completed',
                'created': created_collections,
                'already_existed': already_existed,
                'model_type': model_type,
                'model_name': model_name,
                'dimension': dim
            })
        }
        
    except Refused as e:
        logger.warning(f"Collections refused: {e.code}")
        return {
            'statusCode': 400,
            'headers': {
                'Content-Type': 'application/json'
            },
            'body': json.dumps({'error': str(e), 'code': e.code}),
        }
    except VectorDBNotConfigured as e:
        logger.warning(f"Cannot create collections: {describe_error(e)}")
        return {
            'statusCode': 409,
            'headers': {
                'Content-Type': 'application/json'
            },
            'body': json.dumps({'error': str(e)}),
        }
    except Exception as e:
        logger.error(f"Error creating collections: {describe_error(e)}", exc_info=True)
        return {
            'statusCode': 500,
            'headers': {
                'Content-Type': 'application/json'
            },
            'body': json.dumps({
                'error': 'Internal server error'
            })
        }
