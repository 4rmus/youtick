// Existing Durable Objects and archived operator receipts use these versioned identifiers.
// Keep them independent of the current provider, Worker name and binding name.
export const BRIDGE_SCHEMA = {
    firstJob: 'youtick.livepeer-control-job.v1',
    job: 'youtick.livepeer-control-job.v2',
    reconcile: 'youtick.livepeer-reconcile.v1',
    admission: 'youtick.livepeer-admission.v2',
    admissionReopen: 'youtick.livepeer-admission-reopen.v1',
    admissionStatus: 'youtick.livepeer-admission-status.v1',
    controlOutbox: 'youtick.livepeer-control-outbox.v1',
    operatorOutbox: 'youtick.livepeer-operator-outbox.v1',
    operatorStatus: 'youtick.livepeer-operator-outbox-status.v1',
    webhook: 'youtick.livepeer-webhook-queue.v1',
} as const;

// Accepted only when reading prior records. New operator calls use Market V2 methods.
export const LEGACY_PUBLICATION_METHODS = ['finalize_livepeer_publication', 'suspend_livepeer_sales'] as const;

// Worker and Durable Object revisions can overlap during a rollout. Keep their private RPC path stable.
export const INTERNAL_WEBHOOK_PATH = '/internal/livepeer-webhook';
