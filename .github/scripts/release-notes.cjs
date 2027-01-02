'use strict';

const { readFileSync } = require('node:fs');
const { join } = require('node:path');

// Only fixed copy can reach the UI from an unannotated commit. Never ship its raw subject or body.
const areas = {
	chat: ['대화 화면', 'chat'], composer: ['메시지 입력창', 'the message composer'],
	notifications: ['알림', 'notifications'], sidebar: ['사이드바', 'the sidebar'],
	preview: ['파일 미리보기', 'file previews'], files: ['파일 관리', 'file management'],
	mobile: ['모바일 앱', 'the mobile app'], android: ['Android 앱', 'the Android app'],
	desktop: ['데스크톱 앱', 'the desktop app'], settings: ['설정', 'settings'],
	models: ['모델 선택', 'model selection'], server: ['서버', 'the server'],
};

function summarize(commits) {
	const result = new Map();
	for (const { commit } of commits.slice().reverse()) {
		const match = /^(feat|fix|perf|revert)(?:\(([^)\n]+)\))?!?: /i.exec(commit.message);
		if (!match) continue;
		const [, type, scope] = match.map(value => value?.toLowerCase());
		const area = Object.hasOwn(areas, scope) ? scope : 'app';
		const [ko, en] = areas[area] ?? ['앱', 'the app'];
		const copy = {
			feat: [`${ko}에 새 기능을 추가했습니다.`, `Added new features to ${en}.`],
			fix: [`${ko}에서 발생하던 오류를 수정했습니다.`, `Fixed issues in ${en}.`],
			perf: [`${ko} 성능을 개선했습니다.`, `Improved performance in ${en}.`],
			revert: [`${ko}의 최근 변경을 되돌렸습니다.`, `Reverted a recent change to ${en}.`],
		}[type];
		result.set(`${type}:${area}`, { ko: copy[0], en: copy[1] });
		if (result.size === 8) break;
	}
	return [...result.values()];
}

// Resolve the channel's rolling tag once, before publication. All platforms get the same snapshot.
module.exports = async function releaseNotes({ github, context, tag }) {
	const notes = JSON.parse(readFileSync(join(__dirname, '../../client/release-notes.json'), 'utf8'));
	const { repo, sha } = context;
	const { git, repos } = github.rest;
	const { data: ref } = await git.getRef({ ...repo, ref: `tags/${tag}` });
	const base = ref.object.sha;
	if (base === sha) return { base, sha, highlights: [] };
	let previous = [];
	try {
		const { data } = await repos.getContent({ ...repo, ref: base, path: 'client/release-notes.json' });
		previous = JSON.parse(Buffer.from(data.content, 'base64').toString('utf8'));
	} catch (error) {
		if (error.status !== 404) throw error; // The last build predates the notes file.
	}
	const seen = new Set(previous.map(note => note.id));
	const highlights = notes.filter(note => !seen.has(note.id)).slice(0, 8);
	if (highlights.length) return { base, sha, highlights };

	const { data } = await repos.compareCommitsWithBasehead({ ...repo, basehead: `${base}...${sha}` });
	return { base, sha, highlights: summarize(data.commits) };
};
