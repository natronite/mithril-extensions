import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { evaluateAll, noul } from 'pi-typesafe';

const requests = [];
let failLastBatch = false;
let onLastBatch;
const skills = Array.from({ length: 33 }, (_, i) => ({ name: `skill-${i}` }));
const manualSkill = { name: 'manual', disableModelInvocation: true };

mock.module('pi-typesafe', {
	namedExports: {
		evaluateAll,
		noul,
		authState: () => ({ usable: true }),
		describeAuth: () => ({ level: 'ok', text: 'test' }),
		createTypeSafe: () => ({
			async evaluate({ questions }, { signal }) {
				assert.ok(signal instanceof AbortSignal);
				const keys = Object.keys(questions);
				requests.push(keys);
				if (keys.includes('skill_32')) {
					if (failLastBatch) throw new Error('Test batch failure');
					if (onLastBatch) await onLastBatch(signal);
				}
				const scores = { skill_0: 0.8, skill_1: 0.7, skill_32: 0.9 };
				return {
					answers: Object.fromEntries(keys.map((key) => [key, { probability: scores[key] ?? 0 }])),
					usage: { input_tokens: 0, output_tokens: 0 },
				};
			},
		}),
	},
});

const { default: skillRouter } = await import('./index.ts');
let route;
skillRouter({
	on(name, handler) { if (name === 'before_agent_start') route = handler; },
	registerCommand() {},
});

async function run(input) {
	requests.length = 0;
	const options = { skills: input };
	await route({ prompt: 'Fix the header padding', systemPromptOptions: options }, { ui: {} });
	return options.skills;
}

test('uses one request for 32 eligible skills, excluding manual-only skills', async () => {
	assert.deepEqual(await run([manualSkill, ...skills.slice(0, 32)]), skills.slice(0, 2));
	assert.deepEqual(requests.map((batch) => batch.length), [32]);
});

test('ranks skills globally across batches, including the 33rd skill', async () => {
	assert.deepEqual(await run(skills), [skills[32], skills[0]]);
	assert.deepEqual(requests.map((batch) => batch.length), [32, 1]);
	assert.deepEqual(requests.flat(), skills.map((_, i) => `skill_${i}`));
});

test('restores normal skill discovery if any batch fails', async () => {
	failLastBatch = true;
	try {
		assert.equal(await run(skills), skills);
		assert.deepEqual(requests.map((batch) => batch.length), [32, 1]);
	} finally {
		failLastBatch = false;
	}
});

test('falls back by the deadline even if a batch ignores cancellation', { timeout: 1000 }, async (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const started = Promise.withResolvers();
	const releaseBatch = Promise.withResolvers();
	onLastBatch = (signal) => {
		started.resolve(signal);
		return releaseBatch.promise;
	};
	try {
		const pending = run(skills);
		const signal = await started.promise;
		t.mock.timers.tick(5000);
		assert.equal(await pending, skills);
		assert.equal(signal.aborted, true);
	} finally {
		releaseBatch.resolve();
		onLastBatch = undefined;
	}
});
