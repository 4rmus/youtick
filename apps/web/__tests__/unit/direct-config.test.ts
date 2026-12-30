import { describe, expect, it } from 'vitest';
import { v2Config } from '@/lib/v2/config';
import { contentSecurityPolicy } from '@/lib/csp';

const env = {
    directLogin: 'true', googleClientId: '123-fixture.apps.googleusercontent.com',
    network: 'testnet', fingerprint: '7'.repeat(64), deviceLink: 'true',
    relayerUrl: 'https://relay.test', bridgeUrl: 'https://bridge.test', marketContractId: 'market.testnet',
};
describe('direct identity profile', () => {
    it('needs neither a NEAR Auth client nor CKD and enables wallet calls only explicitly', () => {
        const config = v2Config(env);
        expect(config?.auth).toEqual({ network: 'testnet' });
        expect(config?.direct).toEqual({ googleClientId: env.googleClientId, walletEnabled: false });
        expect(v2Config({ ...env, studioRecovery: 'true' })?.direct?.recoveryEnabled).toBe(true);
        expect(v2Config({ ...env, studioRecovery: 'yes' })).toBeNull();
        expect(v2Config({ ...env, studioRecovery: 'true', network: 'mainnet' })).toBeNull();
        expect(v2Config({ ...env, cryptoRail: 'on' })?.direct?.walletEnabled).toBe(true);
        for (const invalid of [{ network: 'mainnet' }, { marketContractId: 'market.near' }, { legacyEnabled: 'true' },
            { deviceLink: 'false' }, { privateLogin: 'true' }, { fingerprint: undefined }, { googleClientId: 'bad' },
            { cryptoRail: 'typo' }, { directLogin: 'false' }, { directLogin: 'typo' }, { gateAccountId: 'gate.testnet' }]) {
            expect(v2Config({ ...env, ...invalid })).toBeNull();
        }
    });
    it('gates Google recovery independently and requires a direct Studio recovery build', () => {
        const enabled = { ...env, studioRecovery: 'true', googleStudioRecovery: 'true' };
        expect(v2Config(enabled)?.direct?.googleRecoveryEnabled).toBe(true);
        expect(v2Config({ ...enabled, googleStudioRecovery: 'false' })?.direct?.googleRecoveryEnabled).toBeFalsy();
        for (const change of [{ directLogin: 'false' }, { network: 'mainnet' }, { studioRecovery: undefined },
            { googleStudioRecovery: 'yes' }]) expect(v2Config({ ...enabled, ...change })).toBeNull();
    });
    it('opens manual card requests only on the direct testnet with an explicit payment origin', () => {
        const enabled = { ...env, cardPayouts: 'true', paymentServiceUrl: 'https://pay.test' };
        expect(v2Config(enabled)?.direct?.cardPayoutsEnabled).toBe(true);
        expect(v2Config({ ...enabled, cardPayouts: 'false' })?.direct?.cardPayoutsEnabled).toBeFalsy();
        for (const change of [{ directLogin: 'false' }, { network: 'mainnet' }, { cardPayouts: 'typo' },
            { paymentServiceUrl: undefined }, { paymentServiceUrl: 'https://pay.test/invalid' }]) {
            expect(v2Config({ ...enabled, ...change })).toBeNull();
        }
    });
    it('limits the identity script and frame policy to the direct profile', () => {
        expect(contentSecurityPolicy('n', null, null, false, false)).not.toContain('accounts.google.com');
        const csp = contentSecurityPolicy('n', null, null, false, true);
        expect(csp).toContain('https://accounts.google.com/gsi/client');
        expect(csp).toContain('https://accounts.google.com/gsi/style');
        expect(csp).toContain('frame-src https://accounts.google.com/gsi/');
    });
});
