import os
import json
import logging
from typing import Dict, Any

from encoding_library.chunkers.enums import ChunkingType
from encoding_library.models.memory_request_internal_state import MemoryRequestInternalState
from encoding_library.processors.processor_factory import ProcessorFactory
from encoding_library.observability import count, set_request_id, setup_logging, track
from encoding_library.utils.embedding_utils import create_chunks, get_embedding_model_for_customer
from encoding_library.utils.model_registry import get_chunking_params
from encoding_library.utils.paygo import PaygoRefusal, require_within_caps
from encoding_library.utils.vendor_keys import effective_embedding_model

from services.content_logging import default_log_level
from services.content_source import content_sha256, is_source_backed, load_raw_data, to_pointer_state

setup_logging("encoding-server", level=default_log_level())
logger = logging.getLogger()

BATCH_SIZE = int(os.environ.get('BATCH_SIZE', 25))


def _stopped(state: MemoryRequestInternalState, refusal: PaygoRefusal) -> Dict[str, Any]:
    """No batches: a PAYGO encode that can't run now (a FREE cap, no platform
    key) ends here, the record left pending; `code` names why."""
    count("vector_store_skipped_total", data_type=state.data_type, status=refusal.code.lower())
    logger.warning(f"Not encoding {state.data_type}: {refusal.code}")
    return {"batches": [], "code": refusal.code}


@track("parse_and_chunk")
def handler(event: Dict[str, Any], context: Any) -> Dict[str, Any]:
    """
    Parse and Chunk Lambda — first node in the Step Functions V2 pipeline.
    Receives a MemoryRequestInternalState, chunks the text, and returns
    a { "batches": [...] } payload for the downstream Map state.

    For source-backed types (notes, conversations, instructions, parts, memories)
    the input is a pointer: the text is loaded from its source table and the
    batches carry only the chunk plan (offset, count, total and a hash of the
    chunked text), never the chunks. create-and-store reloads and re-chunks.
    """
    try:
        logger.info(f"Received parse-and-chunk request.")

        memory_request_internal_state = MemoryRequestInternalState.from_dict(event)
        set_request_id(memory_request_internal_state.request_id)

        # PAYGO: a FREE customer at a cap is stopped before any work, and an
        # encode that will run on a platform key locked to a model runs on
        # that model from here on (chunk plan, vectors, collection).
        try:
            require_within_caps(memory_request_internal_state.customer_id)
        except PaygoRefusal as e:
            return _stopped(memory_request_internal_state, e)
        (
            memory_request_internal_state.model_type,
            memory_request_internal_state.model_name,
        ) = effective_embedding_model(
            memory_request_internal_state.customer_id,
            memory_request_internal_state.model_type,
            memory_request_internal_state.model_name,
        )

        source_backed = is_source_backed(memory_request_internal_state.data_type)
        if source_backed:
            raw_data = load_raw_data(memory_request_internal_state)
            if raw_data is None:
                return {"batches": []}
            memory_request_internal_state.raw_data = raw_data

        processor = ProcessorFactory.get_processor(memory_request_internal_state)
        text_to_encode = processor.get_text_to_encode(memory_request_internal_state)

        # Only semantic chunking needs the embedding model; recursive chunking
        # should not pay the model load (or require API keys) here.
        chunking_type = memory_request_internal_state.chunking_type or ChunkingType.RECURSIVE.value
        encoder = None
        if chunking_type == ChunkingType.SEMANTIC.value:
            try:
                encoder = get_embedding_model_for_customer(
                    memory_request_internal_state.customer_id,
                    memory_request_internal_state.model_type,
                    memory_request_internal_state.model_name,
                )
            except PaygoRefusal as e:
                return _stopped(memory_request_internal_state, e)
        # Request overrides win; otherwise per-model values from the
        # EmbeddingModelRegistry table (falling back to code defaults)
        chunk_size, chunk_overlap = get_chunking_params(
            memory_request_internal_state.model_type,
            memory_request_internal_state.model_name,
            memory_request_internal_state.chunk_size,
            memory_request_internal_state.chunk_overlap,
        )
        chunks = create_chunks(
            text_to_encode,
            encoder,
            chunking_type=chunking_type,
            chunking_technique=memory_request_internal_state.chunking_technique,
            chunk_size=chunk_size,
            chunk_overlap=chunk_overlap,
        )

        logger.info(f"Chunked into {len(chunks)} pieces across batch_size={BATCH_SIZE}.")

        if source_backed:
            # The resolved chunk size/overlap ride in the plan so create-and-store
            # re-chunks with exactly these values.
            pointer = to_pointer_state(memory_request_internal_state.to_dict())
            pointer["chunk_size"] = chunk_size
            pointer["chunk_overlap"] = chunk_overlap
            digest = content_sha256(text_to_encode)
            batches = [
                {
                    **pointer,
                    "chunk_offset": i,
                    "chunk_count": len(chunks[i:i + BATCH_SIZE]),
                    "chunk_total": len(chunks),
                    "content_sha256": digest,
                }
                for i in range(0, len(chunks), BATCH_SIZE)
            ]
            logger.info(f"Returning {len(batches)} batch plan(s).")
            return {"batches": batches}

        # Strip the heavy text fields after chunking — the full document text is
        # no longer needed downstream and would otherwise blow the 256KB Step
        # Functions payload limit. The record keys/metadata (note_key,
        # memory_key, conversation_key, ...) must survive into every batch:
        # the store step derives vector ids and delete-by-filter handles from them.
        retained_raw_data = processor.get_retained_raw_data(memory_request_internal_state)
        memory_request_internal_state.raw_data = retained_raw_data

        batches = []
        for i in range(0, len(chunks), BATCH_SIZE):
            batch_state = MemoryRequestInternalState(
                data_type=memory_request_internal_state.data_type,
                customer_id=memory_request_internal_state.customer_id,
                client=memory_request_internal_state.client,
                raw_data=retained_raw_data,
                model_type=memory_request_internal_state.model_type,
                model_name=memory_request_internal_state.model_name,
                chunking_type=memory_request_internal_state.chunking_type,
                chunking_technique=memory_request_internal_state.chunking_technique,
                data_chunks=chunks[i:i + BATCH_SIZE],
                request_id=memory_request_internal_state.request_id,
            )
            batch = batch_state.to_dict()
            # Global index of this batch's first chunk, read back by
            # create-and-store. Processors number vector ids within the batch
            # (..._0.._N), so without the offset every batch after the first
            # would reuse the first batch's primary keys. Stamped outside the
            # typed state: the model doesn't know the field and the consumer
            # pops it before from_dict.
            batch["chunk_offset"] = i
            batches.append(batch)

        logger.info(f"Returning {len(batches)} batches.")
        return {"batches": batches}

    except Exception as e:
        logger.error(f"Error in parse_and_chunk_lambda: {str(e)}")
        raise
