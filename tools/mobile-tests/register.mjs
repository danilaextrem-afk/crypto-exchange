// Registers module hooks so the mobile logic tests run in plain Node.js (no Expo, no Metro).
import { register } from 'node:module';
register('./hooks.mjs', import.meta.url);
