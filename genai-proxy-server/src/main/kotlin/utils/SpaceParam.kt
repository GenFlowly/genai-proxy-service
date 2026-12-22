package com.genflowly.utils

import com.genflowly.models.Space
import io.ktor.server.application.ApplicationCall

/**
 * The listing's `space` query parameter: chat when absent, so a client that
 * doesn't send it (a browser, iOS) never sees build items.
 * @throws com.genflowly.messages.InvalidInputException (→ 400) SPACE_INVALID for an unknown space.
 */
fun ApplicationCall.spaceParam(): Space = Space.parse(request.queryParameters[SPACE_PARAM])

const val SPACE_PARAM = "space"

/** The OpenAPI description of the `space` query parameter. */
const val SPACE_PARAM_DESCRIPTION = "chat (default) or build: the space whose items to list"
