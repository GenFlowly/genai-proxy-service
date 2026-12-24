"""Conversation routes in both spaces (ConversationService,
ConversationManagementService): listings, pinned, history, title, pin, read,
fork, projects, delete, a reply's usage and its step texts."""
from fastapi import APIRouter, Request

from hosts.mac.routes import common

router = APIRouter(prefix=common.PREFIX)


def _space(request: Request):
    from items.common import parse_space

    return parse_space(request.query_params.get("space"))


@router.get("/conversations")
async def listing(request: Request):
    from items import conversations

    ident = common.identity(request)
    return await common.answer(lambda: conversations.listing(
        common.storage(), ident.partition, space=_space(request), page_size=request.query_params.get("pageSize"),
        cursor=request.query_params.get("lastEvaluatedKey")))


@router.get("/conversations/pinned")
async def pinned(request: Request):
    from items import conversations

    ident = common.identity(request)
    return await common.answer(lambda: conversations.pinned(
        common.storage(), ident.partition, space=_space(request), page_size=request.query_params.get("pageSize"),
        cursor=request.query_params.get("lastEvaluatedKey")))


@router.get("/chat")
async def history(request: Request):
    from items import conversations

    ident = common.identity(request)
    return await common.answer(conversations.history, common.storage(), ident.partition,
                               common.query(request, "conversationId"), sender=common.sender(ident))


@router.post("/conversation/title")
async def title(request: Request):
    from items import conversations

    ident = common.identity(request)
    return await common.answer(conversations.title, common.storage(), ident.partition, await common.body(request))


def _by_id(name: str, action: str):
    async def route(request: Request):
        from items import conversations

        ident = common.identity(request)
        return await common.answer(getattr(conversations, action), common.storage(), ident.partition,
                                   common.query(request, "conversationId"))

    route.__name__ = name
    return route


router.post("/conversation/pin")(_by_id("pin", "pin"))
router.post("/conversation/unpin")(_by_id("unpin", "unpin"))
router.post("/conversation/read")(_by_id("read", "mark_read"))
router.post("/conversation/unassign-project")(_by_id("unassign_project", "unassign_project"))


@router.post("/conversation/assign-project")
async def assign_project(request: Request):
    from items import conversations

    ident = common.identity(request)
    return await common.answer(conversations.assign_project, common.storage(), ident.partition,
                               common.query(request, "conversationId"), common.query(request, "projectId"))


@router.post("/conversation/fork")
async def fork(request: Request):
    from items import conversations

    ident = common.identity(request)
    return await common.answer(conversations.fork, common.storage(), ident.partition,
                               common.query(request, "conversationId"), common.query(request, "messageId"))


@router.get("/conversation/{conversation_id}/messages/{message_id}/activity-detail")
async def activity_detail(conversation_id: str, message_id: str, request: Request):
    from items import messages

    ident = common.identity(request)
    return await common.answer(messages.activity_detail, common.storage(), common.blobs(), ident.partition,
                               conversation_id, message_id)


@router.delete("/conversation/{conversation_id}")
async def delete(conversation_id: str, request: Request):
    from items import conversations

    ident = common.identity(request)
    return await common.answer(conversations.delete, common.storage(), ident.partition, conversation_id)


@router.get("/message/usage")
async def message_usage(request: Request):
    from items import common as item_common, messages

    ident = common.identity(request)
    conversation_id, message_id = common.query(request, "conversationId"), common.query(request, "messageId")

    def usage():
        if not conversation_id or not message_id:
            raise item_common.missing("conversationId, messageId")
        return messages.usage(common.storage(), ident.partition, conversation_id, message_id)

    return await common.answer(usage)
