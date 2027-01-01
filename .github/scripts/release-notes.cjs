'use strict';

const { readFileSync } = require('node:fs');
const { join } = require('node:path');

// Resolve the channel's rolling tag once, before publication. All platforms get the same snapshot.
module.exports = async function releaseNotes({ github, context, tag }) {
	const notes = JSON.parse(readFileSync(join(__dirname, '../../client/release-notes.json'), 'utf8'));
	const { repo, sha } = context;
	const { git, repos } = github.rest;
	const { data: ref } = await git.getRef({ ...repo, ref: `tags/${tag}` });
	const base = ref.object.sha;
	let previous = [];
	try {
		const { data } = await repos.getContent({ ...repo, ref: base, path: 'client/release-notes.json' });
		previous = JSON.parse(Buffer.from(data.content, 'base64').toString('utf8'));
	} catch (error) {
		if (error.status !== 404) throw error; // The last build predates the notes file.
	}
	const seen = new Set(previous.map(note => note.id));
	const highlights = notes.filter(note => !seen.has(note.id)).slice(0, 8);
	if (highlights.length || base === sha) return { base, sha, highlights };

	// A build without authored notes should still explain what changed. Never include commit bodies.
	const { data } = await repos.compareCommitsWithBasehead({ ...repo, basehead: `${base}...${sha}` });
	const subjects = data.commits.reverse().map(({ commit }) => commit.message.split('\n')[0].trim())
		.filter(title => /^(feat|fix|perf|revert)(\(.+?\))?!?: /i.test(title))
		.map(title => title.replace(/^[^:]+: /, '').replace(/ \(#\d+\)$/, '').slice(0, 160));
	return { base, sha, subjects: [...new Set(subjects)].slice(0, 8) };
};
