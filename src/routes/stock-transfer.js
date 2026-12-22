const express = require('express');
const router = express.Router();
const StockTransferController = require('../controllers/stockTransferController');
const { authMiddleware } = require('../middleware/auth');

router.use(authMiddleware);

router.get('/', StockTransferController.index);
router.get('/create', StockTransferController.create);
router.get('/export', StockTransferController.exportToExcel);
router.post('/', StockTransferController.store);
router.get('/:id', StockTransferController.view);
router.put('/:id/notes', StockTransferController.updateNotes);
router.put('/:id/item/:item_id/quantity', StockTransferController.updateItemQuantity);
router.delete('/:id', StockTransferController.delete);

// API routes
router.get('/api/latest-date', StockTransferController.getLatestDate);

module.exports = router;
