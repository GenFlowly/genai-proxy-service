package com.genflowly.service

import com.genflowly.repository.CacheVersionRepository
import com.genflowly.repository.CacheVersionRepository.Resource
import io.mockk.coEvery
import io.mockk.mockk

/** Cache-version counters for tests: [service] bumps and reads [counters], by owner and resource. */
class FakeCacheVersions {
    val counters = mutableMapOf<Pair<String, Resource>, Long>()

    private val repo = mockk<CacheVersionRepository>().also { repo ->
        coEvery { repo.bump(any(), any()) } answers {
            val at = firstArg<String>() to secondArg<Resource>()
            counters[at] = (counters[at] ?: 0) + 1
        }
        coEvery { repo.getVersions(any()) } answers {
            counters.filterKeys { it.first == firstArg<String>() }.mapKeys { it.key.second }
        }
    }

    val service = CacheVersionService(repo)

    fun of(owner: String, resource: Resource): Long = counters[owner to resource] ?: 0

    fun system(resource: Resource): Long = of(CacheVersionRepository.SYSTEM_VERSIONS_ITEM_ID, resource)
}
