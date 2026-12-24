import { ICON_SHAPES, ICON_SHAPE_NAMES, type IconShape } from "@shared/icon-shapes";
import { msg } from "./i18n";
import { letterMark } from "./project-icons.svelte";

/** The shared shapes with the names the picker shows. */
export interface GalleryIcon { label: string; words: string; path: string }
const LABELS: Record<IconShape, string> = {
	"search": msg("검색"),
	"globe": msg("웹"),
	"link": msg("링크"),
	"database": msg("데이터베이스"),
	"server": msg("서버"),
	"cloud": msg("클라우드"),
	"terminal": msg("터미널"),
	"code": msg("코드"),
	"git-branch": msg("브랜치"),
	"bug": msg("버그"),
	"wrench": msg("도구"),
	"cpu": msg("프로세서"),
	"bot": msg("봇"),
	"brain": msg("두뇌"),
	"sparkles": msg("반짝임"),
	"zap": msg("번개"),
	"message-circle": msg("대화"),
	"mail": msg("메일"),
	"bell": msg("알림"),
	"calendar": msg("달력"),
	"clock": msg("시계"),
	"list-checks": msg("할 일"),
	"file-text": msg("문서"),
	"folder": msg("폴더"),
	"book-open": msg("책"),
	"bookmark": msg("북마크"),
	"newspaper": msg("뉴스"),
	"languages": msg("언어"),
	"pencil": msg("편집"),
	"palette": msg("디자인"),
	"image": msg("이미지"),
	"camera": msg("카메라"),
	"video": msg("동영상"),
	"music": msg("음악"),
	"mic": msg("마이크"),
	"chart-column": msg("차트"),
	"calculator": msg("계산기"),
	"dollar-sign": msg("금액"),
	"shopping-cart": msg("쇼핑"),
	"package": msg("패키지"),
	"briefcase": msg("업무"),
	"users": msg("사람들"),
	"house": msg("집"),
	"map-pin": msg("위치"),
	"smartphone": msg("휴대폰"),
	"monitor": msg("모니터"),
	"gamepad-2": msg("게임"),
	"key": msg("열쇠"),
	"lock": msg("자물쇠"),
	"shield": msg("방패"),
	"flask-conical": msg("실험"),
	"rocket": msg("로켓"),
	"plug": msg("플러그"),
	"puzzle": msg("퍼즐"),
	"star": msg("별"),
	"heart": msg("하트"),
};
export const ICON_GALLERY: Record<string, GalleryIcon> = Object.fromEntries(ICON_SHAPE_NAMES.map((name) => [name, { label: LABELS[name], ...ICON_SHAPES[name] }]));

const byWord = new Map<string, string>();
for (const [name, icon] of Object.entries(ICON_GALLERY)) for (const word of icon.words.split(" ")) if (!byWord.has(word)) byWord.set(word, name);

/** A drawn tile: a gallery shape (`path`) or a character (`text`) on a colour. `plain` has no colour behind it. */
export interface Tile { path?: string; text?: string; hue: number; chroma: number; plain?: boolean }

/** The icon of an item nobody chose one for: the shape its name suggests, else its first letter. */
export function autoTile(id: string): Tile {
	const { letter, hue } = letterMark(id);
	const parts = id.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/);
	const name = parts.map((p) => byWord.get(p)).find(Boolean);
	return { ...(name ? { path: ICON_GALLERY[name]!.path } : { text: letter }), hue, chroma: 0.1 };
}
