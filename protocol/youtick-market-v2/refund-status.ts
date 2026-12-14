// Read-only proof. It must never authorize the contract's refund_ticket action.
export function refundStatusMessage(network: string, contract: string, ticketId: string, expires: string) {
    return ['youtick.refund-status.v1', network, contract, ticketId, expires].join('\n');
}
