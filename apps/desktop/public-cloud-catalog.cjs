const fs = require('node:fs');

function validModels(value) {
  return Array.isArray(value) ? value.filter((model) => model?.id && model?.enabled !== false) : [];
}

function createPublicCloudCatalog({ path, fetchModels, fsImpl = fs, onFallback = () => {} }) {
  function readCache() {
    try {
      return validModels(JSON.parse(fsImpl.readFileSync(path, 'utf8')));
    } catch {
      return [];
    }
  }

  return {
    readCache,
    async load() {
      try {
        const models = validModels(await fetchModels());
        if (!models.length) throw new Error('Frakio Cloud model catalog 为空。');
        fsImpl.mkdirSync(require('node:path').dirname(path), { recursive: true });
        fsImpl.writeFileSync(path, JSON.stringify(models));
        return models;
      } catch (error) {
        const cached = readCache();
        if (cached.length) {
          onFallback(error, cached);
          return cached;
        }
        throw error;
      }
    },
  };
}

module.exports = { createPublicCloudCatalog, validModels };
