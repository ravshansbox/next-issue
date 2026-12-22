import { serve } from '../../src/worker/serve.mts';

const root = process.env.WORKER_ROOT;
if (root === undefined) {
  throw new Error('WORKER_ROOT is not set');
}
process.exitCode = await serve(root);
