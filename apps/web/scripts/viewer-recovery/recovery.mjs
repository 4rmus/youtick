// Independent origin, bundled only for the local experiment. Never export the CKD open or a general signer.
import { challenge, client, gate, pathFor } from 'recovery-lab/ckd.mjs';
import { deviceConsent, ticketReceipt } from 'recovery-lab/consent.mjs';
import { buildCardPurchaseDevice, signatureExpiry } from '../../lib/ticket-keys/messages';
import { prepareViewerRecovery } from '../../lib/v2/viewer-recovery';

const binding = { network: 'testnet', contractId: 'paid-media-v1.testnet' };
const publicationId = 'job-settle';
const index = 3; // Verify an actual indexed key, not just the lab's index-zero fixture.
const unpad = value => value.replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
const open = (recipient, reply) => recipient.open(reply.p, { gate, path: pathFor(reply.p), ...reply })(index);

window.enroll = async ({ root, device, reference = '9'.repeat(64) }) => {
    const recipient = client(root);
    const result = open(recipient, await window.enrollment(recipient.keys));
    const ticket = { index, ticketId: result.id, publicKey: 'ed25519:' + result.publicKey,
        sign: text => result.sign(text).replaceAll('-', '+').replaceAll('_', '/') + '==' };
    return {
        ticket_id: result.id,
        ticket_public_key: ticket.publicKey,
        device: buildCardPurchaseDevice({ binding, ticket, publicationId, device,
            paymentReferenceHmac: reference, grossMinor: '500', currency: 'USD', expiresAtMs: signatureExpiry(Date.now()) }),
    };
};

window.recover = async ({ root, device, snapshot, other }) => {
    let state = snapshot;
    const target = device.sessionPublicKey.slice(8);
    const recipient = client(root);
    const input = {
        ...binding, origin: 'https://viewer.example.test', publicationId, index, ticketId: snapshot.ticket.ticket_id,
        device: { ...device, sign: bytes => window.proveDevice(new TextDecoder().decode(bytes)) },
        signal: new AbortController().signal,
        view: async (market, name) => {
            if (market !== binding.contractId) throw new Error('wrong_market');
            if (name === 'get_ticket') return state.ticket;
            if (name === 'get_publication') return state.publication;
            throw new Error('unexpected_view');
        },
        confirm: async intent => intent.sessionPublicKey === device.sessionPublicKey && intent.index === index,
    };
    return prepareViewerRecovery({
        ...input, openTicket: async (intent, expected) => {
            const { id } = await window.begin({ device: target, ...recipient.keys });
            const consent = deviceConsent(location.origin, id, target, challenge(recipient.keys));
            const deviceSig = unpad(await window.proveDevice(consent));
            const { reply } = await window.authenticate({ id, deviceSig });
            const recovered = open(recipient, reply);
            if (other) {
                // Supply a genuine open to the real browser adapter for a different enrolled owner.
                // A failure before the key check or an attempt to sign must fail the experiment.
                state = other;
                let supplied = false;
                const rejected = await prepareViewerRecovery({
                    ...input, ticketId: other.ticket.ticket_id,
                    openTicket: async () => {
                        supplied = true;
                        return { ...recovered, sign() { throw new Error('cross_account_sign'); } };
                    },
                }).then(() => false, error => error.message === 'viewer_recovery_denied');
                if (!supplied || !rejected) throw new Error('owner_check_failed');
                state = snapshot;
            }
            const owner = recovered.publicKey;
            if ('ed25519:' + owner !== expected || recovered.id !== intent.ticketId) throw new Error('wrong_owner');
            const ticketSig = recovered.sign(ticketReceipt(consent, owner, reply));
            if (!(await window.finish({ id, owner, ticketSig })).verified) throw new Error('receipt_denied');
            state = await window.refresh();
            return recovered;
        },
    });
};
