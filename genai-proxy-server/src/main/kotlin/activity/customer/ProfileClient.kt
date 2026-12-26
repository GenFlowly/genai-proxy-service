package com.genflowly.activity.customer

import com.genflowly.config.AppConfig
import com.genflowly.service.CustomerProfileService
import com.genflowly.utils.authenticatedAzp
import io.ktor.server.application.ApplicationCall

/**
 * The app whose profile row a profile route reads or changes, from the token's azp as every
 * other route resolves it: the admin panel's row for an admin-panel token, else the web app's
 * (the row the sub-only fallback prefers for an azp no app lists). An admin-panel token never
 * reaches the web-app row, and a web-app token never the admin panel's.
 */
fun ApplicationCall.profileClient(customerProfileService: CustomerProfileService): String =
    if (customerProfileService.isAdminPanelToken(authenticatedAzp())) AppConfig.CLIENT_ADMIN_PANEL
    else AppConfig.CLIENT_REACT_APP
