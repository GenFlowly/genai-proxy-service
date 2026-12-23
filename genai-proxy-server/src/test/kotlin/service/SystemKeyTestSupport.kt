package com.genflowly.service

import com.genflowly.models.SystemApiKey
import com.genflowly.models.SystemKeyKind
import com.genflowly.repository.SystemApiKeysRepository
import com.genflowly.repository.SystemKeyTransition
import io.mockk.coEvery
import io.mockk.mockk

/**
 * SystemApiKeys as a map behind a mocked [SystemApiKeysRepository], with the
 * repository's conditions (put if absent, transition from the expected
 * status), so service and route tests run whole flows without DynamoDB.
 */
class FakeSystemKeyTable {
    val rows = linkedMapOf<String, SystemApiKey>()
    val repository: SystemApiKeysRepository = mockk()

    init {
        coEvery { repository.queryKind(any()) } answers { rows.values.filter { it.kind == firstArg<SystemKeyKind>() } }
        coEvery { repository.get(any(), any()) } answers { rows[firstArg()] }
        coEvery { repository.putIfAbsent(any()) } answers {
            val row = firstArg<SystemApiKey>()
            if (row.keyId in rows) false else true.also { rows[row.keyId] = row }
        }
        coEvery { repository.transition(any(), any(), any()) } answers {
            val change = thirdArg<SystemKeyTransition>()
            applyTransition(firstArg(), change)
        }
        coEvery { repository.rotate(any(), any(), any(), any()) } answers {
            val newRow = arg<SystemApiKey>(0)
            val oldKeyId = arg<String>(1)
            val change = arg<SystemKeyTransition>(3)
            val old = rows[oldKeyId]
            if (newRow.keyId in rows || old == null || old.status !in change.from) false
            else true.also {
                rows[newRow.keyId] = newRow
                applyTransition(oldKeyId, change)
            }
        }
        coEvery { repository.activateAndRetire(any(), any(), any(), any(), any(), any()) } answers {
            val newKeyId = arg<String>(0)
            val activation = arg<SystemKeyTransition>(2)
            val oldKeyId = arg<String>(3)
            val oldChange = arg<SystemKeyTransition>(5)
            val fresh = rows[newKeyId]
            val old = rows[oldKeyId]
            if (fresh == null || fresh.status !in activation.from || old == null || old.status !in oldChange.from) false
            else true.also {
                applyTransition(newKeyId, activation)
                applyTransition(oldKeyId, oldChange)
            }
        }
        coEvery { repository.delete(any()) } answers { rows.remove(firstArg<String>()); Unit }
        coEvery { repository.touchLastUsed(any(), any()) } answers {
            rows[firstArg()]?.let { rows[it.keyId] = it.copy(lastUsedAt = secondArg()) }
        }
        coEvery { repository.queryRetiringDue(any(), any()) } answers {
            val kind = firstArg<SystemKeyKind>()
            val now = secondArg<String>()
            rows.values.filter { it.kind == kind && it.status == com.genflowly.models.SystemKeyStatus.RETIRING && (it.retireAt ?: "~") <= now }
                .map { it.keyId to it.aiVendor }
        }
    }

    fun applyTransition(keyId: String, change: SystemKeyTransition): SystemApiKey? {
        val row = rows[keyId] ?: return null
        if (row.status !in change.from) return null
        if (change.requireNoAssignedCustomers && row.assignedCustomers > 0) return null
        val updated = change.set.entries.fold(row.copy(status = change.to)) { r, (name, value) -> r.with(name, value) }
            .let { r -> change.setNumbers.entries.fold(r) { acc, (name, value) -> acc.withNumber(name, value) } }
            .let { r -> change.remove.fold(r) { acc, name -> acc.with(name, null) } }
        rows[keyId] = updated
        return updated
    }

    private fun SystemApiKey.withNumber(name: String, value: Long): SystemApiKey = when (name) {
        SystemApiKeysRepository.COLLECTION_COUNT -> copy(collectionCount = value)
        SystemApiKeysRepository.ROW_COUNT -> copy(rowCount = value)
        else -> error("the fake table doesn't know number attribute $name")
    }

    private fun SystemApiKey.with(name: String, value: String?): SystemApiKey = when (name) {
        SystemApiKeysRepository.LABEL -> copy(label = value ?: label)
        SystemApiKeysRepository.TIER -> copy(tier = value?.let { com.genflowly.models.SystemKeyTier.valueOf(it) } ?: tier)
        SystemApiKeysRepository.LOCKED_MODEL -> copy(lockedModel = value)
        SystemApiKeysRepository.RETIRE_AT -> copy(retireAt = value)
        SystemApiKeysRepository.VALIDATED_AT -> copy(validatedAt = value)
        SystemApiKeysRepository.INVALID_AT -> copy(invalidAt = value)
        SystemApiKeysRepository.INVALID_REASON -> copy(invalidReason = value)
        SystemApiKeysRepository.UPDATED_AT -> copy(updatedAt = value)
        SystemApiKeysRepository.UPDATED_BY -> copy(updatedBy = value)
        SystemApiKeysRepository.ENCRYPTED_KEY -> copy(encryptedKey = value ?: encryptedKey)
        SystemApiKeysRepository.KEY_LAST4 -> copy(keyLast4 = value ?: keyLast4)
        SystemApiKeysRepository.STAGED_ENCRYPTED_KEY -> copy(stagedEncryptedKey = value)
        else -> error("the fake table doesn't know attribute $name")
    }
}
