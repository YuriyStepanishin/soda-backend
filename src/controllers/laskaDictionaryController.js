import {
  importAgents,
  importProducts,
} from '../services/laskaDictionaryService.js';

export const runAgentsImport = async (req, res) => {
  try {
    const imported = await importAgents();

    res.json({
      success: true,
      message: 'Довідник ТА імпортовано',
      imported,
    });
  } catch (error) {
    console.error('[LASKA AGENTS ERROR]', error);

    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

export const runProductsImport = async (req, res) => {
  try {
    const result = await importProducts();

    if (result.status !== 'imported') {
      return res.status(409).json({
        success: false,
        message: result.status === 'changed'
          ? 'Версію файлу змінено під час імпорту. Повторіть спробу.'
          : 'Файл на Google Drive старіший за вже імпортовану версію.',
        ...result,
      });
    }

    res.json({
      success: true,
      message: 'Довідник товарів імпортовано й синхронізовано',
      ...result,
    });
  } catch (error) {
    console.error('[LASKA PRODUCTS ERROR]', error);

    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};
