/**
 * For a test that starts a real task in a process of its own: `-r` this file.
 * The task then loads its keys as in the image, only from TEST_KEYSTORE_ROOT
 * and without the `age` program, which exists only in the image.
 */
import { createRequire } from 'node:module';

const load = createRequire(__filename);
const ageCli = load('@/pipelines/ageCli');
const { testAge } = load('./secretStore');

ageCli.PIPELINE_KEYSTORE_ROOT = process.env.TEST_KEYSTORE_ROOT;
Object.assign(ageCli.FixedAgeCli.prototype, testAge);
