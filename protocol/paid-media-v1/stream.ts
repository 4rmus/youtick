import descriptor from './stream-profile.json';

export const STREAM_PROFILE = {
    profile_id: 'paid-media-v1',
    profile_config_sha256: descriptor.stream.hash,
} as const;

export function isStreamPublication(value: unknown): boolean {
    if (!value || typeof value !== 'object') return false;
    return 'profile_id' in value && 'profile_config_sha256' in value
        && value.profile_id === STREAM_PROFILE.profile_id
        && value.profile_config_sha256 === STREAM_PROFILE.profile_config_sha256;
}
