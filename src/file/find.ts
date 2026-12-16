import { pathRepair } from "@wxn0brp/db-core/base/customFileCpu";
import { VQueryT } from "@wxn0brp/db-core/types/query";
import { resolveCompiledSearch } from "@wxn0brp/db-core/utils/compileQuery";
import { updateFindObject } from "@wxn0brp/db-core/utils/projection";
import { FileCpuOpts } from "../types";
import { exists } from "../utils";
import {
	createRL,
	getDelimiter,
	getDelimiterBuffer,
	readBlocks,
	scanRecords,
} from "./utils";

function resolveSource(file: string, opts: FileCpuOpts) {
	if (opts.journal?.isActive()) {
		const stagingPath = opts.journal.getStagingPath(file);
		if (stagingPath) return stagingPath;
	}
	return file;
}

export async function find(
	file: string,
	config: VQueryT.Find,
	opts: FileCpuOpts,
): Promise<any[]> {
	file = pathRepair(file);
	const readFile = resolveSource(file, opts);

	if (!(await exists(readFile))) return [];

	const blocks = await readBlocks(readFile, opts);
	if (!blocks) return findStreaming(readFile, config, opts);

	const matches = resolveCompiledSearch(config);
	const findOpts = config.findOpts ?? {};
	const results = [];
	for (const raw of blocks) {
		if (raw.length === 0) continue;
		const block = raw.toString("utf8");
		if (!block.trim()) continue;

		const obj = opts.format.parse(block, opts.opts);
		if (!matches(obj)) continue;
		const res = updateFindObject(obj, findOpts);
		if (res) results.push(res);
	}
	return results;
}

export async function findOne(
	file: string,
	config: VQueryT.FindOne,
	opts: FileCpuOpts,
): Promise<any | null> {
	file = pathRepair(file);
	const readFile = resolveSource(file, opts);

	if (!(await exists(readFile))) return null;

	const delimiter = getDelimiterBuffer(opts);
	const matches = resolveCompiledSearch(config);
	const findOpts = config.findOpts ?? {};
	for await (const raw of scanRecords(readFile, delimiter)) {
		if (raw.length === 0) continue;
		const block = raw.toString("utf8");
		if (!block.trim()) continue;

		const obj = opts.format.parse(block, opts.opts);
		if (!matches(obj)) continue;
		const res = updateFindObject(obj, findOpts);
		if (res) return res;
	}
	return null;
}

async function findStreaming(
	readFile: string,
	config: VQueryT.Find,
	opts: FileCpuOpts,
) {
	const rl = createRL(readFile, getDelimiter(opts));
	const matches = resolveCompiledSearch(config);
	const findOpts = config.findOpts ?? {};
	const results = [];
	try {
		for await (const block of rl) {
			if (!block) continue;
			const trimmed = block.trim();
			if (!trimmed) continue;

			const obj = opts.format.parse(block, opts.opts);
			if (!matches(obj)) continue;
			const res = updateFindObject(obj, findOpts);
			if (res) results.push(res);
		}
	} finally {
		rl.close();
	}
	return results;
}
