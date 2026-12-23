import json
import logging
from typing import Any, Dict, List, Tuple

from encoding_library.models.encoding.part_model import PartModel
from encoding_library.models.memory_request_internal_state import MemoryRequestInternalState
from encoding_library.utils.vector_db import (
    CUSTOMER_ID_MAX_LENGTH,
    add_customer_id_field,
    shared_collection_name,
)

from .data_processor import DataProcessor

logger = logging.getLogger()


class PartProcessor(DataProcessor):
    """
    Processor for parts, the named pieces of prompt text instructions place.

    Shaped like InstructionProcessor: note_value/title/client/created_at as
    unified search reads them, part_key as the grouping and deletion handle.
    Only a part's latest version is indexed; the store step deletes its prior
    chunks before inserting.
    """

    HEAVY_RAW_FIELDS = frozenset({'text'})

    def validate(self, state: MemoryRequestInternalState) -> bool:
        data = state.raw_data
        if not (data.get('part_id') or data.get('partId')):
            raise ValueError("Missing required part field: part_id")
        if not data.get('text'):
            raise ValueError("Missing required part field: text")
        try:
            part = PartModel.from_dict(data)
            logger.info(f"Validated PartModel for part_id: {part.part_id}")
        except Exception as e:
            raise ValueError(f"Invalid PartModel data: {str(e)}")
        return True

    def to_sqs_message(self, state: MemoryRequestInternalState) -> Tuple[str, Dict[str, Any]]:
        state.raw_data = PartModel.from_dict(state.raw_data).to_dict()
        message_body = json.dumps(state.to_dict())
        message_attributes = {
            'customerId': {
                'StringValue': str(state.customer_id),
                'DataType': 'String'
            }
        }
        return message_body, message_attributes

    def prepare_for_vector_db(self, state: MemoryRequestInternalState, embeddings: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
        part = PartModel.from_dict(state.raw_data)
        return [
            {
                "id": f"{part.part_id}_{i}",
                "customer_id": state.customer_id[:CUSTOMER_ID_MAX_LENGTH],
                "vector": chunk_data['vector'],
                "note_value": chunk_data['text'][:65535],
                "title": (part.name or "")[:500],
                "part_key": part.part_id[:256],
                "version": part.version,
                "client": state.client[:100],
                "created_at": part.created_at,
            }
            for i, chunk_data in enumerate(embeddings)
        ]

    def get_text_to_encode(self, state: MemoryRequestInternalState) -> str:
        """The name, then the text: the name counts toward a match."""
        part = PartModel.from_dict(state.raw_data)
        return f"{part.name}\n\n{part.text}" if part.name else part.text

    def get_collection_name(self, state: MemoryRequestInternalState) -> str:
        return shared_collection_name("parts", state.model_name)

    def get_collection_schema(self, dim: int = 384, description: str = "") -> Any:
        from pymilvus import DataType, MilvusClient

        schema = MilvusClient.create_schema(auto_id=False, enable_dynamic_field=True, description=description)
        schema.add_field(field_name="id", datatype=DataType.VARCHAR, max_length=256, is_primary=True)
        schema.add_field(field_name="vector", datatype=DataType.FLOAT_VECTOR, dim=dim)
        schema.add_field(field_name="note_value", datatype=DataType.VARCHAR, max_length=65535)
        schema.add_field(field_name="title", datatype=DataType.VARCHAR, max_length=512)
        schema.add_field(field_name="part_key", datatype=DataType.VARCHAR, max_length=256)
        schema.add_field(field_name="version", datatype=DataType.INT64)
        schema.add_field(field_name="client", datatype=DataType.VARCHAR, max_length=100)
        schema.add_field(field_name="created_at", datatype=DataType.VARCHAR, max_length=64)
        add_customer_id_field(schema)

        index_params = MilvusClient.prepare_index_params()
        index_params.add_index(field_name="vector", index_type="AUTOINDEX", metric_type="COSINE")

        return schema, index_params
