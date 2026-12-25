"""The 422 for a malformed request names where and what went wrong, never what
was sent. FastAPI's default handler echoes the whole body as `input`, and a
body may carry a key the routes would refuse (`llm_credentials`, `api_key`)."""
from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse

from encoding_library.observability import redact

_KEPT = ("loc", "msg", "type")


async def validation_error_without_the_body(request: Request, exc: RequestValidationError) -> JSONResponse:
    detail = [
        {key: (redact(str(value)) if key == "msg" else value) for key, value in error.items() if key in _KEPT}
        for error in exc.errors()
    ]
    return JSONResponse(status_code=422, content={"detail": detail})


def install(app: FastAPI) -> None:
    app.add_exception_handler(RequestValidationError, validation_error_without_the_body)
