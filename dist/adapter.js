import { AdapterBase } from "@wxn0brp/db-core/base/adapter";
import { pathRepair } from "@wxn0brp/db-core/base/customFileCpu";
import { AdapterInitError, ErrorCodes, TransactionError, } from "@wxn0brp/db-core/errors";
import { addId, addIdBulk } from "@wxn0brp/db-core/helpers/addId";
import { findUtil } from "@wxn0brp/db-core/utils/findUtil";
import { promises } from "fs";
import { join, resolve, sep } from "path";
import { FileAdapterUtils } from "./adapter.utils.js";
import { extendJson, format } from "./format.js";
import { DirJournal } from "./journal.js";
import { exists, cleanupTmpFiles } from "./utils.js";
import { version } from "./version.js";
export class FileAdapter extends AdapterBase {
    fileCpu;
    utils;
    folder;
    options;
    _inited = false;
    format;
    fileCpuOpts;
    journal;
    activeTx = null;
    version = version;
    capabilities = {
        transactions: true,
        indexes: false,
        persistent: true,
    };
    /**
     * Creates a new instance of FileAdapter.
     * @param folder - The folder where database files are stored.
     * @param options - The options object.
     * @param fileCpu - The file cpu instance
     * @param utils - The utils instance
     */
    constructor(folder, options, fileCpu, utils = new FileAdapterUtils()) {
        super();
        this.fileCpu = fileCpu;
        this.utils = utils;
        this.folder = folder;
        this.journal = new DirJournal(folder);
        this.options = {
            maxFileSize: 2 * 1024 * 1024, //2 MB
            format: "json5:x",
            ...options,
        };
        if (typeof this.options.format === "string") {
            const [name, x] = this.options.format.split(":");
            if (format[name]) {
                if (x)
                    this.format = extendJson(format[name]);
                else
                    this.format = {
                        ...format[name],
                    };
            }
            else {
                throw new AdapterInitError(new Error(`Unknown format: ${this.options.format}`), {
                    format: this.options.format,
                });
            }
        }
        else {
            this.format = this.options.format;
        }
        this.fileCpuOpts = {
            format: this.format,
            opts: this.options,
        };
    }
    async init() {
        try {
            if (!(await exists(this.folder)))
                await promises.mkdir(this.folder, {
                    recursive: true,
                });
            await this.journal.cleanupStaging();
            await cleanupTmpFiles(this.folder);
            await this.format?.init?.();
        }
        catch (err) {
            throw new AdapterInitError(err, {
                folder: this.folder,
                format: this.options.format,
            });
        }
    }
    _getCollectionPath(collection) {
        return this.folder + "/" + pathRepair(collection) + "/";
    }
    _ensureQueryFormat(query) {
        query.control ||= {};
        query.control.dir ||= {};
    }
    /**
     * Validate transaction handle.
     * If transaction is active, query must have matching transaction handle.
     * If no transaction is active, query must not have transaction handle.
     * If journal is poisoned, reject all operations.
     */
    _validateTransaction(query) {
        if (this.journal.isPoisoned()) {
            throw new TransactionError("journal is poisoned from previous failed commit, cannot perform operations", {
                code: ErrorCodes.TRANSACTION_FAILED,
                context: {
                    op: "validateTransaction",
                    collection: query?.collection,
                },
            });
        }
        const txHandle = query.transaction;
        if (this.activeTx) {
            if (!txHandle || txHandle.id !== this.activeTx.id) {
                throw new TransactionError("transaction is active but operation has no or mismatched handle", {
                    code: ErrorCodes.TRANSACTION_FAILED,
                    context: {
                        op: "validateTransaction",
                        collection: query?.collection,
                        handle: txHandle?.id,
                        active: this.activeTx.id,
                    },
                });
            }
        }
    }
    _getOpts() {
        return {
            ...this.fileCpuOpts,
            journal: this.journal,
        };
    }
    /**
     * Get a list of available databases in the specified folder.
     */
    async getCollections() {
        const allCollections = await promises.readdir(this.folder, {
            recursive: true,
            withFileTypes: true,
        });
        const collections = allCollections
            .filter(dirent => dirent.isDirectory())
            .map(dirent => {
            const parentPath = resolve(dirent.parentPath);
            const baseFolder = resolve(this.folder);
            if (parentPath === baseFolder)
                return dirent.name;
            return join(parentPath.replace(baseFolder + sep, ""), dirent.name);
        });
        return collections;
    }
    /**
     * Check and create the specified collection if it doesn't exist.
     */
    async ensureCollection(collection) {
        if (await this.issetCollection(collection))
            return false;
        const c_path = this._getCollectionPath(collection);
        if (this.journal.isActive()) {
            if (!this.journal.hasMkdir(c_path)) {
                this.journal.bufferMkdir(c_path);
            }
            return true;
        }
        await promises.mkdir(c_path, {
            recursive: true,
        });
        return true;
    }
    /**
     * Check if a collection exists.
     */
    async issetCollection(collection) {
        const path = this._getCollectionPath(collection);
        if (this.journal.hasMkdir(path))
            return true;
        try {
            await promises.access(path);
            return true;
        }
        catch {
            return false;
        }
    }
    /**
     * Add a new entry to the specified database.
     */
    async add(query) {
        this._validateTransaction(query);
        const { collection, data } = query;
        this._ensureQueryFormat(query);
        await this.ensureCollection(collection);
        const c_path = this._getCollectionPath(collection);
        const file = c_path +
            (await this.utils.getLastFile(c_path, this.options.maxFileSize, query, this._getOpts()));
        if (this.activeTx && !query.transaction) {
            query.transaction = this.activeTx;
        }
        await addId(query, this);
        await this.fileCpu.add(file, query, this._getOpts());
        return data;
    }
    /**
     * Find entries in the specified database based on search criteria.
     */
    async find(query) {
        this._validateTransaction(query);
        await this.ensureCollection(query.collection);
        this._ensureQueryFormat(query);
        const c_path = this._getCollectionPath(query.collection);
        let files = await this.utils.getSortedFiles(c_path, query, this._getOpts());
        if (files.length === 0)
            return [];
        files = files.map(file => c_path + file);
        const data = await findUtil(query, this.fileCpu, files, this._getOpts());
        return data || [];
    }
    /**
     * Find the first matching entry in the specified database based on search criteria.
     */
    async findOne(query) {
        this._validateTransaction(query);
        const { collection } = query;
        this._ensureQueryFormat(query);
        await this.ensureCollection(collection);
        const c_path = this._getCollectionPath(collection);
        const files = await this.utils.getSortedFiles(c_path, query, this._getOpts());
        for (const f of files) {
            const data = (await this.fileCpu.findOne(c_path + f, query, this._getOpts()));
            if (data)
                return data;
        }
        return null;
    }
    /**
     * Update entries in the specified database based on search criteria and an updater function or object.
     */
    async update(query) {
        this._validateTransaction(query);
        const { collection } = query;
        this._ensureQueryFormat(query);
        await this.ensureCollection(collection);
        return await this.utils.operationUpdater(this._getCollectionPath(collection), this.fileCpu.update.bind(this.fileCpu), false, query, this._getOpts());
    }
    /**
     * Update the first matching entry in the specified database based on search criteria and an updater function or object.
     */
    async updateOne(query) {
        this._validateTransaction(query);
        const { collection } = query;
        this._ensureQueryFormat(query);
        await this.ensureCollection(collection);
        const res = await this.utils.operationUpdater(this._getCollectionPath(collection), this.fileCpu.update.bind(this.fileCpu), true, query, this._getOpts());
        return res[0] ?? null;
    }
    /**
     * Remove entries from the specified database based on search criteria.
     */
    async remove(query) {
        this._validateTransaction(query);
        const { collection } = query;
        this._ensureQueryFormat(query);
        await this.ensureCollection(query.collection);
        return await this.utils.operationUpdater(this._getCollectionPath(collection), this.fileCpu.remove.bind(this.fileCpu), false, query, this._getOpts());
    }
    /**
     * Remove the first matching entry from the specified database based on search criteria.
     */
    async removeOne(query) {
        this._validateTransaction(query);
        const { collection } = query;
        this._ensureQueryFormat(query);
        await this.ensureCollection(query.collection);
        const res = await this.utils.operationUpdater(this._getCollectionPath(collection), this.fileCpu.remove.bind(this.fileCpu), true, query, this._getOpts());
        return res[0] ?? null;
    }
    /**
     * Removes a database collection from the file system.
     */
    async removeCollection(collection) {
        await promises.rm(this._getCollectionPath(collection), {
            recursive: true,
            force: true,
        });
        return true;
    }
    async beginTransaction(id, _collections) {
        if (this.activeTx)
            throw new TransactionError("transaction already active", {
                code: ErrorCodes.TRANSACTION_FAILED,
                context: {
                    op: "beginTransaction",
                    handle: id,
                    active: this.activeTx.id,
                },
            });
        if (this.journal.isPoisoned()) {
            throw new TransactionError("journal is poisoned from previous failed commit, cannot begin new transaction", {
                code: ErrorCodes.TRANSACTION_FAILED,
                context: {
                    op: "beginTransaction",
                    handle: id,
                },
            });
        }
        const handle = {
            id,
        };
        this.journal.begin();
        this.activeTx = handle;
        return handle;
    }
    async commitTransaction(handle) {
        if (!this.activeTx || this.activeTx.id !== handle.id) {
            throw new TransactionError("transaction handle mismatch", {
                code: ErrorCodes.TRANSACTION_FAILED,
                context: {
                    op: "commitTransaction",
                    handle: handle?.id,
                    active: this.activeTx?.id,
                },
            });
        }
        try {
            await this.journal.commit();
        }
        catch (err) {
            this.activeTx = null;
            try {
                await this.journal.rollback();
            }
            catch { }
            this.journal.resetPoisoned();
            throw new TransactionError("Transaction commit failed", {
                cause: err,
                context: {
                    op: "commitTransaction",
                    handle: handle.id,
                },
            });
        }
        this.activeTx = null;
    }
    async rollbackTransaction(handle) {
        if (!this.activeTx || this.activeTx.id !== handle.id) {
            throw new TransactionError("transaction handle mismatch", {
                code: ErrorCodes.TRANSACTION_FAILED,
                context: {
                    op: "rollbackTransaction",
                    handle: handle?.id,
                    active: this.activeTx?.id,
                },
            });
        }
        try {
            await this.journal.rollback();
        }
        catch (err) {
            this.activeTx = null;
            this.journal.resetPoisoned();
            throw new TransactionError("Transaction rollback failed", {
                cause: err,
                context: {
                    op: "rollbackTransaction",
                    handle: handle.id,
                },
            });
        }
        this.activeTx = null;
    }
    /**
     * Recover from failed transaction state.
     * Resets active transaction, performs rollback, and clears poisoned state.
     */
    async recover() {
        this.activeTx = null;
        try {
            await this.journal.rollback();
        }
        catch { }
        this.journal.resetPoisoned();
    }
    async count(config) {
        this._validateTransaction(config);
        await this.ensureCollection(config.collection);
        this._ensureQueryFormat(config);
        const c_path = this._getCollectionPath(config.collection);
        const files = await this.utils.getSortedFiles(c_path, config, this._getOpts());
        if (files.length === 0)
            return 0;
        let count = 0;
        for (const f of files) {
            const matches = await this.fileCpu.find(c_path + f, config, this._getOpts());
            count += matches.length;
        }
        return count;
    }
    async bulkAdd(query) {
        this._validateTransaction(query);
        const { collection, datas } = query;
        this._ensureQueryFormat(query);
        await this.ensureCollection(collection);
        const c_path = this._getCollectionPath(collection);
        const file = c_path +
            (await this.utils.getLastFile(c_path, this.options.maxFileSize, query, this._getOpts()));
        if (this.activeTx && !query.transaction) {
            query.transaction = this.activeTx;
        }
        await addIdBulk(query, this);
        if (typeof this.fileCpu.addBulk === "function") {
            await this.fileCpu.addBulk(file, query, this._getOpts());
            return datas;
        }
        const results = [];
        for (const data of datas) {
            const singleQuery = {
                collection,
                data,
                id_gen: query.id_gen,
                control: query.control,
                transaction: query.transaction,
            };
            await this.fileCpu.add(file, singleQuery, this._getOpts());
            results.push(data);
        }
        return results;
    }
}
