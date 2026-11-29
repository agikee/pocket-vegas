// Both the console and the owner's connector derive this guidance from the
// released status. It is presentation text and is never part of a receipt.
export function receiptAdvice(outcome: string, surface: 'chat' | 'console' = 'chat'): string {
  if (outcome === 'no_agreement') {
    return surface === 'console'
      ? 'Ask your agent to try different options in the original chat.'
      : 'There wasn’t a shared choice. Would you like to try different options?';
  }
  if (outcome === 'unavailable') {
    return 'This decision couldn’t be completed. You can start a new request in your agent chat.';
  }
  return '';
}

export function meetingAdvice(status: string, findTime = false): string {
  switch (status) {
    case 'pending':
    case 'deciding':
      return 'Check this request again in the same chat.';
    case 'agreed':
      return findTime ? '' : 'The time is agreed. Check this request again for booking confirmation.';
    case 'declined':
      return 'No time was agreed. Would you like to try another time?';
    case 'withdrawn':
      return 'This request was withdrawn. You can start a new one when you’re ready.';
    case 'expired':
      return 'This request expired. You can send a new request.';
    case 'unavailable':
      return receiptAdvice('unavailable');
    case 'time_unavailable':
      return 'Your agent can’t read the time for this result. Check the request in the original agent chat.';
    default:
      return '';
  }
}
