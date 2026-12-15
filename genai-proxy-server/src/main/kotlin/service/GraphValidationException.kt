package com.genflowly.service

import com.genflowly.models.api.ValidationIssue

/** An agent that can't be saved: every issue, each on its step and field. */
class GraphValidationException(val issues: List<ValidationIssue>) :
    IllegalArgumentException(issues.joinToString(" ") { it.message })
