import { tempDir } from './temp-dir.mts';

process.env.HOME = await tempDir();
