package com.genflowly.models

/**
 * Who pays the AI vendors for a customer. A BYOK customer brings every key
 * and never touches the platform's; a PAYGO customer runs on the platform's
 * keys. Stored on every CustomerProfile row as `accountClass`.
 */
enum class AccountClass {
    BYOK,
    PAYGO;

    companion object {
        /** The class a profile row stores, or null for a row without one or with an unknown value. */
        fun fromStored(value: String?): AccountClass? = entries.firstOrNull { it.name == value }

        /** The class an admin typed, ignoring case and surrounding spaces; null when it names none. */
        fun parse(value: String): AccountClass? = entries.firstOrNull { it.name.equals(value.trim(), ignoreCase = true) }
    }
}

/**
 * A PAYGO customer's tier: FREE runs under the FREE caps, PAID has none.
 * Stored on the profile row as `tier`; meaningless for BYOK.
 */
enum class AccountTier {
    FREE,
    PAID;

    companion object {
        /** The tier a profile row stores, or null for a row without one or with an unknown value. */
        fun fromStored(value: String?): AccountTier? = entries.firstOrNull { it.name == value }

        /** The tier an admin typed, ignoring case and surrounding spaces; null when it names none. */
        fun parse(value: String): AccountTier? = entries.firstOrNull { it.name.equals(value.trim(), ignoreCase = true) }
    }
}

/**
 * A customer's class and tier as their profile stores them. A null class is
 * a row the class migration has not reached yet; it is treated as BYOK, as
 * every customer was before classes existed. [adminPanel]: the profile is
 * the admin panel's own account (client ADMIN_PANEL), whose generations run
 * on every platform key whatever its class.
 */
data class CustomerAccount(val accountClass: AccountClass?, val tier: AccountTier?, val adminPanel: Boolean = false) {
    /** Whether the FREE caps apply: PAYGO on FREE, or on no tier, since FREE is where PAYGO starts. */
    val isCapped: Boolean get() = accountClass == AccountClass.PAYGO && tier != AccountTier.PAID

    companion object {
        /** A profile row with no class: never capped, never on the platform's keys. */
        val UNCLASSIFIED = CustomerAccount(null, null)

        fun fromStored(accountClass: String?, tier: String?, adminPanel: Boolean = false) =
            CustomerAccount(AccountClass.fromStored(accountClass), AccountTier.fromStored(tier), adminPanel)
    }
}
