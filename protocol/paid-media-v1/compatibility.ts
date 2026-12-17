// These literal bytes are shared with deployed clients and previously paid jobs.
// A change needs a versioned reader before a writer can use the new format.
export const MEDIA_WIRE = {
    controlDomain: 'youtick.paid-media-livepeer-v1.control',
    fingerprint: 'youtick.livepeer-source-fingerprint.v1',
    uploadIntent: 'youtick.livepeer-upload-intent.v2',
    uploadLease: 'youtick.livepeer-upload-lease.v1',
    playbackToken: 'youtick.livepeer-playback-token.v3',
} as const;
