// Your area and saved delivery address, from settings.json next to this file (QC-Search.ps1 asks for them the first time):
// { "location": "Area, State 400001", "address": "B 12 Example Towers" }
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

let saved = {};
try { saved = JSON.parse(readFileSync(join(import.meta.dirname, 'settings.json'), 'utf8')); } catch {}
export const LOCATION = saved.location || 'your area';
// Finds your address among the ones saved in an app, however it is punctuated ("B 12 Example" = "B/ 12 example"). Matches
// nothing when no address is set.
const words = String(saved.address || '').split(/[^\p{L}\p{N}]+/u).filter(Boolean);
export const ADDRESS = words.length ? new RegExp(words.join('[^\\p{L}\\p{N}]+'), 'iu') : /$^/;
