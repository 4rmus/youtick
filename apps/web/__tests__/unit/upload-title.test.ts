import { it, expect } from 'vitest';
import { hasTitleContent } from '../../../../protocol/paid-media-v1/title';
import titleVectors from '../../../../protocol/paid-media-v1/upload-title-vectors.json';

it.each(titleVectors)('matches Market title whitespace rules: $name', ({ title, accepted }) => {
    expect(hasTitleContent(title)).toBe(accepted);
});
