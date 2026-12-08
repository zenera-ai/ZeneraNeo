import { liveModelSuite } from './live-model-suite.ts';

// Claude served through Vertex: the Anthropic adapter on a Vertex partner
// client, which is the route deployed projects take to Claude.
liveModelSuite({
    label: 'vertex anthropic',
    ref: {
        provider: 'vertex',
        model: 'anthropic/claude-opus-5-5',
        maxTokens: 1024,
    },
    enabled: Boolean(
        process.env.GOOGLE_CLOUD_PROJECT ||
        process.env.GOOGLE_APPLICATION_CREDENTIALS ||
        process.env.VERTEX_API_KEY,
    ),
});
