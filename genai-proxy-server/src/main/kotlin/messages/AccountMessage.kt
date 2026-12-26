package com.genflowly.messages

enum class AccountMessage(override val english: String) : ServerMessage {
    ACCOUNT_DELETE_CONFIRMATION_MISSING("Confirm by sending confirmation \"{confirmation}\""),
    ACCOUNT_DELETE_REFUSED("Account can't be deleted here"),
    ACCOUNT_DELETE_FAILED("Failed to delete the account"),
    ACCOUNT_DELETE_ADMIN_PANEL_REFUSED("Admin-panel accounts can't be deleted here"),
    ACCOUNT_PROFILE_NOT_FOUND("Profile not found"),
    ACCOUNT_USERNAME_TAKEN("Username is already taken"),
    ACCOUNT_DELETED("This account no longer exists."),
    ACCOUNT_LOGIN_NOT_DELETED("Your data is being deleted, but your sign-in can't be removed automatically. Contact support to have it removed."),
}
