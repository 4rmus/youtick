import { handleNearRpcRequest } from '@/app/api/near-rpc/proxy';
import { APP_CONFIG } from '../constants';
import { parseLivepeerPublication } from '../livepeer-publication';
import { parseViewResponse, viewBody } from '../near-view';
import type { V2Config } from './config';

// Run the existing rate-limited read proxy in-process. A Worker cannot rely on fetching its own URL.
export async function readPublicScreening(config: V2Config | null, id: string | null, headers: Headers) {
    if (!config || !id || !/^[A-Za-z0-9._:-]{1,128}$/.test(id)) return null;
    try {
        const request = new Request(new URL('/api/near-rpc', APP_CONFIG.publicAppUrl), {
            method: 'POST', headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': headers.get('cf-connecting-ip') || 'unknown' },
            body: viewBody(config.marketContractId, 'get_publication', { publication_id: id }),
            signal: AbortSignal.timeout(3000),
        });
        const response = await handleNearRpcRequest(request, 'read');
        const item = parseLivepeerPublication(await parseViewResponse(response), id);
        return item.availability === 'TAKEDOWN' ? null : item;
    } catch {
        return null;
    }
}
