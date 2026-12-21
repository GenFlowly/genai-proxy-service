package com.genflowly.models

import kotlinx.serialization.Serializable

@Serializable
data class SystemVendorModelsResponse(
    val aiVendor: AIVendor,
    val models: List<String>
)
