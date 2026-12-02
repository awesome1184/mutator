import { generateInfinitePuzzle, publicPuzzle, type GenerationProgress } from '../../shared/engine/generator.ts';
import type { Puzzle, TierId } from '../../shared/engine/types.ts';

type GenerateRequest = {
  id: number;
  tier: TierId;
  index: number;
  seed: string;
};

type GenerateResponse =
  | { type: 'progress'; id: number; progress: GenerationProgress }
  | { type: 'result'; id: number; puzzle: Puzzle }
  | { type: 'error'; id: number; message: string };

type WorkerScope = {
  onmessage: ((event: MessageEvent<GenerateRequest>) => void) | null;
  postMessage: (message: GenerateResponse) => void;
};

const workerScope = self as unknown as WorkerScope;

workerScope.onmessage = (event): void => {
  const request = event.data;
  try {
    const puzzle = generateInfinitePuzzle(
      request.tier,
      request.index,
      request.seed,
      (progress) => {
        workerScope.postMessage({ type: 'progress', id: request.id, progress });
      }
    );
    workerScope.postMessage({ type: 'result', id: request.id, puzzle: publicPuzzle(puzzle) });
  } catch (error) {
    workerScope.postMessage({
      type: 'error',
      id: request.id,
      message: error instanceof Error ? error.message : String(error)
    });
  }
};
