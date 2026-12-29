import json
import logging
from typing import Any, Dict, List, Tuple

from encoding_library.models.encoding.part_model import PartModel
from encoding_library.models.memory_request_internal_state import MemoryRequestInternalState
from encoding_library.utils.vector_db import CUSTOMER_ID_MAX_LENGTH, fit, row_id

from .data_processor import DataProcessor
from .instruction_processor import InstructionProcessor

logger = logging.getLogger()

# In front of a part's key in its chunks' ids: a part and an instruction must
# never share an id (vector_db.row_id).
PART_ID_PREFIX = "part:"


class PartProcessor(DataProcessor):
    """
    Processor for parts, the named pieces of prompt text instructions place.

    A part's rows live in the instructions collection of its model. The row
    says what it is: a part's instruction_key is empty, which no lookup of an
    instruction can name, and part_key, a dynamic field no instruction has,
    is its grouping and deletion handle. Only a part's latest version is
    indexed; the store step deletes its prior chunks before inserting.
    """

    HEAVY_RAW_FIELDS = frozenset({'text'})

    def __init__(self):
        self._instructions = InstructionProcessor()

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
                "id": row_id(state.customer_id, f"{PART_ID_PREFIX}{part.part_id}", i),
                "customer_id": state.customer_id[:CUSTOMER_ID_MAX_LENGTH],
                "vector": chunk_data['vector'],
                "note_value": fit(chunk_data['text'], 65535),
                "title": fit(part.name, 512),
                "instruction_key": "",
                "part_key": part.part_id[:256],
                "version": part.version,
                "category": "",
                "client": fit(state.client, 100),
                "created_at": part.created_at,
            }
            for i, chunk_data in enumerate(embeddings)
        ]

    def get_text_to_encode(self, state: MemoryRequestInternalState) -> str:
        """The name, then the text: the name counts toward a match."""
        part = PartModel.from_dict(state.raw_data)
        return f"{part.name}\n\n{part.text}" if part.name else part.text

    def get_collection_name(self, state: MemoryRequestInternalState) -> str:
        return self._instructions.get_collection_name(state)

    def get_collection_schema(self, dim: int = 384, description: str = "") -> Any:
        return self._instructions.get_collection_schema(dim=dim, description=description)
