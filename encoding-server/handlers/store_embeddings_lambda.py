import os
import logging
from typing import Dict, Any

from botocore.exceptions import ClientError

from encoding_library.processors.processor_factory import ProcessorFactory
from encoding_library.models.memory_request_internal_state import MemoryRequestInternalState
from encoding_library.observability import count, describe_error, set_request_id, setup_logging, track
from encoding_library.utils.model_registry import build_collection_description, resolve_model
from encoding_library.utils.vector_db import ensure_collection, get_milvus_client

from handlers.keyed_items import delete_from_parts_collections, delete_prior_chunks, delete_stored_batch, mark_synced
from handlers.vector_sync_pending import clear_pending
from services.content_logging import StepFailed, default_log_level
from services import vector_db_endpoints

setup_logging("encoding-server", level=default_log_level())
logger = logging.getLogger()
# Before any connection to a customer's own vector DB (services/vector_db_endpoints.py).
vector_db_endpoints.install()


@track("vector_store")
def handler(event: Dict[str, Any], context: Any) -> Dict[str, Any]:
    """
    Store Zilliz Handler - Phase 5 Map State Final Node
    Receives a MemoryRequestInternalState dict with an appended 'vectors' list.
    """
    try:
        memory_request_internal_state = MemoryRequestInternalState.from_dict(event)
        set_request_id(memory_request_internal_state.request_id)
        customer_id = memory_request_internal_state.customer_id
        if not customer_id:
            raise ValueError("customer_id is missing from the payload")

        vectors = memory_request_internal_state.vectors
        if not vectors:
            logger.warning("No vectors in iteration payload; skipping.")
            return event

        logger.info(f"Storing {len(vectors)} vectors for customer {customer_id}")

        milvus_client = get_milvus_client(customer_id)
        processor = ProcessorFactory.get_processor(memory_request_internal_state)
        collection_name = processor.get_collection_name(memory_request_internal_state)



        records = processor.prepare_for_vector_db(memory_request_internal_state, vectors)

        # Shared collections are created on first write (the onboarding
        # /create-collections lambda also warms them). Dim comes from the
        # actual vectors, so it always matches the embedding model used.
        model_type, model_name = resolve_model(
            memory_request_internal_state.model_type,
            memory_request_internal_state.model_name,
        )
        dim = len(records[0]["vector"])
        schema, index_params = processor.get_collection_schema(
            dim=dim,
            description=build_collection_description(model_type, model_name, dim),
        )
        if ensure_collection(milvus_client, collection_name, schema, index_params):
            logger.info(f"Created missing collection '{collection_name}' (dim={dim})")

        delete_prior_chunks(milvus_client, collection_name, memory_request_internal_state)
        delete_stored_batch(milvus_client, collection_name, customer_id, records)

        result = milvus_client.insert(collection_name=collection_name, data=records)
        # No flush: Zilliz serverless auto-seals segments and reads see growing
        # data, so per-insert flush buys nothing — and the cluster allows ~1
        # flush per 20s TOTAL (gRPC RateLimiter, rate=0.05). The Map state runs
        # up to 3 chunk batches concurrently, so any payload over one batch had
        # sibling flushes exhaust pymilvus's retries and fail the execution
        # AFTER its insert succeeded — long messages never embedded.
        milvus_ids = [r["id"] for r in records]

        count("vector_store_chunks_total", result.get("insert_count", 0),
              data_type=memory_request_internal_state.data_type)
        logger.info(f"Inserted {result.get('insert_count', 0)} records into '{collection_name}'.")
        delete_from_parts_collections(milvus_client, collection_name, memory_request_internal_state)
        clear_pending(customer_id, memory_request_internal_state.data_type, memory_request_internal_state.raw_data)

        if memory_request_internal_state.data_type == "NOTE":
            try:
                import boto3
                dynamodb = boto3.client('dynamodb', region_name=os.getenv('AWS_REGION', 'us-east-1'))
                raw_data = memory_request_internal_state.raw_data or {}
                note_key = raw_data.get("note_key") or raw_data.get("noteKey") or raw_data.get("note_id")
                
                if note_key:
                    table_name = os.getenv('CUSTOMER_NOTES_TABLE', 'CustomerNotes')
                    # Mark synced AND drop the note out of the batch work queue by
                    # removing embedding_status (sparse-GSI key). REMOVE of an
                    # absent attribute is a no-op, so this is safe for the realtime
                    # path too (those notes never carry embedding_status).
                    dynamodb.update_item(
                        TableName=table_name,
                        Key={
                            'customerId': {'S': customer_id},
                            'noteKey': {'S': note_key}
                        },
                        UpdateExpression=(
                            "SET is_synced_with_milvus = :val, milvus_ids = :ids "
                            "REMOVE embedding_status, embedding_batch_id"
                        ),
                        ExpressionAttributeValues={
                            ':val': {'BOOL': True},
                            ':ids': {'L': [{'S': str(mid)} for mid in milvus_ids]}
                        },
                        # A note deleted meanwhile must stay deleted: an update
                        # on a missing item would create a bare row.
                        ConditionExpression="attribute_exists(noteKey)",
                    )
                    logger.info(f"Successfully updated DDB for noteKey {note_key} with {len(milvus_ids)} milvus_ids")
                else:
                    logger.warning("note_key missing in raw_data, skipping DDB update")
            except ClientError as e:
                if e.response.get("Error", {}).get("Code") == "ConditionalCheckFailedException":
                    # Its deletion job removes the vectors just stored.
                    count("vector_store_note_deleted_total")
                    logger.info(f"Note {note_key} was deleted while it was being stored; not marking it synced")
                else:
                    count("vector_store_ddb_writeback_failure_total", data_type="NOTE")
                    logger.error(f"Failed to update DDB for NOTE: {describe_error(e)}")
            except Exception as e:
                # Swallowed by design (the vectors ARE stored), but counted:
                # the note is never marked synced, so unalarmed failures here
                # cause silent re-processing drift.
                count("vector_store_ddb_writeback_failure_total", data_type="NOTE")
                logger.error(f"Failed to update DDB for NOTE: {describe_error(e)}")

        mark_synced(memory_request_internal_state, milvus_ids)

        # Clear heavy fields after insertion to avoid Step Functions 256KB payload limit
        memory_request_internal_state.vectors = []
        return memory_request_internal_state.to_dict()

    except Exception as e:
        logger.error(f"Error in store_embeddings handler: {describe_error(e)}", exc_info=True)
        raise StepFailed(describe_error(e)) from None

