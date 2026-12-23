import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { OBJLoader } from "three/examples/jsm/loaders/OBJLoader.js";
import { STLLoader } from "three/examples/jsm/loaders/STLLoader.js";

const clay = 0x889abd;

async function parse(data: ArrayBuffer, ext: string) {
	if (ext === "OBJ") {
		const object = new OBJLoader().parse(new TextDecoder().decode(data));
		object.traverse(node => {
			if (!(node instanceof THREE.Mesh)) return;
			for (const material of [node.material].flat()) {
				if (material instanceof THREE.MeshPhongMaterial && !material.vertexColors) material.color.setHex(clay);
			}
		});
		return object;
	}
	const view = new DataView(data);
	if (ext === "STL") {
		// STLLoader allocates arrays from the binary face count before reading faces.
		if (84 + view.getUint32(80, true) * 50 !== data.byteLength && !new TextDecoder().decode(data.slice(0, 9)).includes("solid")) throw Error("Invalid STL");
		const geometry = new STLLoader().parse(data);
		geometry.computeVertexNormals();
		const vertexColors = geometry.hasAttribute("color");
		const mesh = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ vertexColors, color: vertexColors ? 0xffffff : clay }));
		mesh.rotation.x = -Math.PI / 2;
		return mesh;
	}
	// Only self-contained glTF. Do not follow sidecar paths or remote resources.
	const glb = view.getUint32(0, true) === 0x46546c67;
	const json = JSON.parse(new TextDecoder().decode(glb ? data.slice(20, 20 + view.getUint32(12, true)) : data));
	for (const resource of [...(json.buffers ?? []), ...(json.images ?? [])]) {
		if (resource.uri != null && !/^data:/i.test(resource.uri)) throw Error("External resource");
	}
	const manager = new THREE.LoadingManager().setURLModifier(url => {
		if (!/^(blob|data):/i.test(url)) throw Error("External resource");
		return url;
	});
	return (await new GLTFLoader(manager).parseAsync(data, "")).scene;
}

function dispose(root: THREE.Object3D) {
	root.traverse(node => {
		const mesh = node as THREE.Mesh;
		mesh.geometry?.dispose();
		if (!mesh.material) return;
		for (const mat of [mesh.material].flat()) {
			for (const value of Object.values(mat)) {
				if (value instanceof THREE.Texture) {
					value.image?.close?.();
					value.dispose();
				}
			}
			mat.dispose();
		}
	});
}

export async function showModel(canvas: HTMLCanvasElement, data: ArrayBuffer, ext: string, signal: AbortSignal) {
	if (signal.aborted) return;
	const model = await parse(data, ext);
	if (signal.aborted) {
		dispose(model);
		return;
	}
	let renderer: THREE.WebGLRenderer | undefined;
	let controls: OrbitControls | undefined;
	let observer: ResizeObserver | undefined;
	function cleanup() {
		observer?.disconnect();
		controls?.dispose();
		dispose(model);
		renderer?.dispose();
	}
	try {
		const bounds = new THREE.Box3().setFromObject(model).getBoundingSphere(new THREE.Sphere());
		if (!Number.isFinite(bounds.radius) || bounds.radius <= 0) throw Error("Empty model");
		const scene = new THREE.Scene();
		const group = new THREE.Group();
		group.add(model);
		group.scale.setScalar(1 / bounds.radius);
		group.position.copy(bounds.center).multiplyScalar(-1 / bounds.radius);
		const light = new THREE.DirectionalLight(0xffffff, 2.2);
		light.position.set(4, 7, 5);
		scene.add(group, light, new THREE.HemisphereLight(0xffffff, 0x9898ad, 1.9));
		const camera = new THREE.PerspectiveCamera(40, 1, 0.01, 100);
		renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
		renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
		const orbit = controls = new OrbitControls(camera, canvas);
		orbit.enablePan = false;
		orbit.minDistance = 0.2;
		orbit.maxDistance = 30;
		const draw = () => renderer?.render(scene, camera);
		const reset = () => {
			camera.position.set(0.45, 0.3, 1).setLength(3.4 / Math.min(camera.aspect, 1));
			orbit.update();
			draw();
		};
		const resize = () => {
			const { clientWidth: w, clientHeight: h } = canvas;
			if (!w || !h) return;
			camera.aspect = w / h;
			camera.updateProjectionMatrix();
			renderer?.setSize(w, h, false);
			draw();
		};
		resize();
		reset();
		orbit.addEventListener("change", draw);
		observer = new ResizeObserver(resize);
		observer.observe(canvas);
		signal.addEventListener("abort", cleanup, { once: true });
		return reset;
	} catch (error) {
		cleanup();
		throw error;
	}
}
