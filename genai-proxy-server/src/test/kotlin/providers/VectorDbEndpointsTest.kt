package com.genflowly.providers

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

/** Which vector DB endpoints an admin may add; the cluster calls themselves run on the retrieval server (UA-508). */
class VectorDbEndpointsTest {

    private val endpoints = VectorDbEndpoints()

    @Test
    fun `only https Zilliz hosts are endpoints`() {
        assertEquals(
            "https://in03-abc.serverless.gcp-us-west1.cloud.zilliz.com",
            endpoints.normalize(" https://IN03-abc.serverless.gcp-us-west1.cloud.zilliz.com/ "),
        )
        assertEquals(
            "https://in01-abc.aws-us-west-2.vectordb.zillizcloud.com:19530",
            endpoints.normalize("https://in01-abc.aws-us-west-2.vectordb.zillizcloud.com:19530"),
        )
        listOf(
            "http://in03-abc.cloud.zilliz.com",
            "https://localhost",
            "https://127.0.0.1",
            "https://[::1]",
            "https://169.254.169.254",
            "https://in03-abc.cloud.zilliz.com.evil.example",
            "https://evilzilliz.com",
            "https://user:pw@in03-abc.cloud.zilliz.com",
            "https://in03-abc.cloud.zilliz.com/v2/vectordb",
            "https://in03-abc.cloud.zilliz.com?x=1",
            "https://in03-abc.cloud.zilliz.com:8080",
            "in03-abc.cloud.zilliz.com",
            "",
        ).forEach { assertNull(endpoints.normalize(it), it) }
    }

    @Test
    fun `configured host suffixes replace Zilliz Cloud's`() {
        val custom = VectorDbEndpoints(hostSuffixes = listOf("milvus.example.org"))
        assertEquals("https://db.milvus.example.org", custom.normalize("https://db.milvus.example.org"))
        assertNull(custom.normalize("https://in03-abc.cloud.zilliz.com"))
    }
}
