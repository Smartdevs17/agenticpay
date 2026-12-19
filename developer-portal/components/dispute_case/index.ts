/**
 * Lazy-loaded streaming dispute case component under route-level code splitting (#1796).
 */

export interface DisputeCaseChunk {
  caseId: string;
  sequence: number;
  summary: string;
  done: boolean;
}

export async function loadDisputeCaseStream(
  caseId: string,
  onChunk: (chunk: DisputeCaseChunk) => void,
): Promise<{ chunksEmitted: number }> {
  let chunksEmitted = 0;
  onChunk({
    caseId,
    sequence: 1,
    summary: 'Initial dispute metadata loaded',
    done: true,
  });
  chunksEmitted += 1;
  return { chunksEmitted };
}
