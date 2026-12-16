package com.genflowly.activity.admin

import com.genflowly.repository.CacheVersionRepository
import com.genflowly.service.CacheVersionService
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.server.application.ApplicationCall
import io.ktor.server.request.header
import io.ktor.server.response.header
import io.ktor.server.response.respond

/** The ETag of a System resource at [version]: `"<resource>:<version>"`, quoted as HTTP wants it. */
fun adminEtag(resource: CacheVersionRepository.Resource, version: Long): String = "\"${resource.name}:$version\""

/** Whether an If-None-Match header value names [etag] (weak or strong) or is `*`. */
fun ifNoneMatchMatches(ifNoneMatch: String?, etag: String): Boolean {
    if (ifNoneMatch.isNullOrBlank()) return false
    return ifNoneMatch.split(',').map { it.trim().removePrefix("W/") }.any { it == "*" || it == etag }
}

/**
 * Answers an admin list read with the System [resource]'s version as its
 * ETag, and with 304 Not Modified, before [load] reads anything, when the
 * request's If-None-Match already names it. Costs one GetItem of the
 * cache-version item. When the version can't be read the list is served
 * without an ETag. `Cache-Control: no-store` keeps admin data out of the
 * browser's own cache: the admin panel keeps the body itself and sends
 * If-None-Match.
 */
suspend inline fun <reified T : Any> ApplicationCall.respondVersioned(
    versions: CacheVersionService,
    resource: CacheVersionRepository.Resource,
    load: () -> T,
) {
    val version = versions.systemVersion(resource)
    if (version == null) {
        respond(load())
        return
    }
    val etag = adminEtag(resource, version)
    response.header(HttpHeaders.ETag, etag)
    response.header(HttpHeaders.CacheControl, "no-store")
    if (ifNoneMatchMatches(request.header(HttpHeaders.IfNoneMatch), etag)) {
        respond(HttpStatusCode.NotModified)
        return
    }
    respond(load())
}
