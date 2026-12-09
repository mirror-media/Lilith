export function assertSecureSessionSecret(secret: string | undefined) {
  if (
    !secret ||
    secret.trim().length < 32 ||
    secret.trim() ===
      'default_session_secret_and_it_should_be_more_than_32_characters'
  ) {
    throw new Error(
      'READr Google OAuth/MCP requires an explicitly configured SESSION_SECRET of at least 32 non-padding characters'
    )
  }
}
