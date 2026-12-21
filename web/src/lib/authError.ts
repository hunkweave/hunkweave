export interface CliAuthErrorInfo {
  provider: string;
  loginCommand: string;
}

const CLI_AUTH_ERROR_RE =
  /^([a-z0-9_-]+) requires authentication\. Run `([^`]+)` in your terminal to sign in, then retry\./i;

/** Extracts provider and terminal login command from a backend `AiError::AuthRequired` message. */
export function parseCliAuthError(message: string | null | undefined): CliAuthErrorInfo | null {
  if (!message) return null;
  const match = CLI_AUTH_ERROR_RE.exec(message.trim());
  if (!match) return null;
  return {
    provider: match[1],
    loginCommand: match[2],
  };
}
