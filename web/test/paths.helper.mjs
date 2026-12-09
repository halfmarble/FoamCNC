// Where the tests find the repo's folders: the repo root, web/, sheets/ (the DXFs) and fixture/ (the builder).
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';

export const WEB_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
export const ROOT = join(WEB_DIR, '..');
export const DXF_DIR = join(ROOT, 'sheets');
export const FIXTURE_DIR = join(ROOT, 'fixture');
