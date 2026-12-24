export const UNPARSED_EMAIL = {
  subject: 'No subject',
  text: 'This message was captured, but its MIME content could not be parsed.',
} as const

export function isUnparsedEmail(
  stored: Readonly<{ internetMessageId: string | null; subject: string; text: string }>,
): boolean {
  return (
    stored.internetMessageId === null &&
    stored.subject === UNPARSED_EMAIL.subject &&
    stored.text === UNPARSED_EMAIL.text
  )
}
