package com.genflowly.service

import com.genflowly.repository.CacheVersionRepository
import com.genflowly.repository.CustomerProfileRepository
import io.mockk.coVerify
import io.mockk.mockk
import kotlinx.coroutines.test.runTest
import kotlin.test.Test

class VendorAllowlistServiceTest {

    @Test
    fun `saving the allowlist bumps its version`() = runTest {
        val profiles = mockk<CustomerProfileRepository>(relaxed = true)
        val cacheVersions = mockk<CacheVersionService>(relaxed = true)

        VendorAllowlistService(profiles, cacheVersions).saveAllowedProviderIds(listOf(" OpenAI ", "anthropic"), "CU-ADMIN")

        coVerify { profiles.saveVendorAllowlist(listOf("openai", "anthropic"), "CU-ADMIN") }
        coVerify(exactly = 1) { cacheVersions.bumpSystem(CacheVersionRepository.Resource.VENDOR_ALLOWLIST) }
    }
}
