import { app } from 'electron';
import { applyAppIdentity } from './appIdentity';

// Imported for its side effect, ahead of every module that may read userData.
applyAppIdentity(app);
