const { query, transaction } = require('../config/database');

class StockTransfer {
    // Build WHERE clause from list filters: { seller_id, date_from, date_to, product }
    static buildFilter(filters = {}) {
        const where = [];
        const params = [];
        const isDate = (value) => /^\d{4}-\d{2}-\d{2}$/.test(value || '');

        const sellerId = parseInt(filters.seller_id);
        if (sellerId) {
            where.push('st.seller_id = ?');
            params.push(sellerId);
        }
        if (isDate(filters.date_from)) {
            where.push('st.transfer_date >= ?');
            params.push(`${filters.date_from} 00:00:00`);
        }
        if (isDate(filters.date_to)) {
            where.push('st.transfer_date <= ?');
            params.push(`${filters.date_to} 23:59:59`);
        }
        if (filters.product && filters.product.trim()) {
            where.push(`EXISTS (
                SELECT 1 FROM stock_transfer_items fi
                JOIN products fp ON fi.product_id = fp.id
                WHERE fi.stock_transfer_id = st.id AND (fp.name LIKE ? OR fp.barcode LIKE ?)
            )`);
            const term = `%${filters.product.trim()}%`;
            params.push(term, term);
        }

        return {
            whereSql: where.length ? `WHERE ${where.join(' AND ')}` : '',
            params
        };
    }

    static async getAll(page = 1, pageSize = 50, filters = {}) {
        const offset = (page - 1) * pageSize;
        const { whereSql, params } = this.buildFilter(filters);

        const sql = `
            SELECT st.*, s.full_name as seller_name,
                   COALESCE(agg.items_count, 0) as items_count,
                   COALESCE(agg.total_quantity, 0) as total_quantity,
                   COALESCE(agg.total_amount, 0) as total_amount
            FROM stock_transfers st
            JOIN sellers s ON st.seller_id = s.id
            LEFT JOIN (
                SELECT stock_transfer_id,
                       SUM(quantity > 0) as items_count,
                       SUM(quantity) as total_quantity,
                       SUM(quantity * seller_price) as total_amount
                FROM stock_transfer_items
                GROUP BY stock_transfer_id
            ) agg ON agg.stock_transfer_id = st.id
            ${whereSql}
            ORDER BY st.transfer_date DESC, st.id DESC
            LIMIT ${parseInt(pageSize)} OFFSET ${parseInt(offset)}
        `;

        return await query(sql, params);
    }

    static async getCount(filters = {}) {
        const { whereSql, params } = this.buildFilter(filters);
        const sql = `SELECT COUNT(*) as total FROM stock_transfers st ${whereSql}`;
        const result = await query(sql, params);
        return result[0].total;
    }

    // Totals for the whole filtered set (not just the current page)
    static async getSummary(filters = {}) {
        const { whereSql, params } = this.buildFilter(filters);
        const sql = `
            SELECT COUNT(DISTINCT st.id) as transfers_count,
                   COALESCE(SUM(sti.quantity), 0) as total_quantity,
                   COALESCE(SUM(sti.quantity * sti.seller_price), 0) as total_amount
            FROM stock_transfers st
            LEFT JOIN stock_transfer_items sti ON sti.stock_transfer_id = st.id
            ${whereSql}
        `;
        const result = await query(sql, params);
        return result[0];
    }

    // One row per transferred product, for the Excel export
    static async getExportRows(filters = {}) {
        const { whereSql, params } = this.buildFilter(filters);
        const sql = `
            SELECT st.id, st.transfer_date, st.notes, s.full_name as seller_name,
                   p.name as product_name, p.barcode,
                   sti.quantity, sti.seller_price,
                   (sti.quantity * sti.seller_price) as subtotal
            FROM stock_transfers st
            JOIN sellers s ON st.seller_id = s.id
            JOIN stock_transfer_items sti ON sti.stock_transfer_id = st.id
            JOIN products p ON sti.product_id = p.id
            ${whereSql}
            ORDER BY st.transfer_date DESC, st.id DESC, p.name ASC
        `;
        return await query(sql, params);
    }

    static async findById(id) {
        const sql = `
            SELECT st.*, s.full_name as seller_name
            FROM stock_transfers st
            JOIN sellers s ON st.seller_id = s.id
            WHERE st.id = ?
            LIMIT 1
        `;
        const results = await query(sql, [id]);
        return results[0] || null;
    }

    static async getItems(transferId) {
        const sql = `
            SELECT sti.*, p.name as product_name, p.barcode, p.is_deleted as product_is_deleted,
                   COALESCE(si.quantity, 0) as seller_stock,
                   COALESCE(wi.quantity, 0) as warehouse_stock
            FROM stock_transfer_items sti
            JOIN stock_transfers st ON sti.stock_transfer_id = st.id
            JOIN products p ON sti.product_id = p.id
            LEFT JOIN seller_inventory si ON si.seller_id = st.seller_id AND si.product_id = sti.product_id
            LEFT JOIN warehouse_inventory wi ON wi.product_id = sti.product_id
            WHERE sti.stock_transfer_id = ?
            ORDER BY p.name ASC
        `;
        return await query(sql, [transferId]);
    }

    static async create(sellerId, items, notes = null, transferDate = null, user = null) {
        const AuditLog = require('./AuditLog');

        return await transaction(async (conn) => {
            // Validate warehouse has enough stock
            for (const item of items) {
                const [warehouse] = await conn.execute(
                    'SELECT quantity FROM warehouse_inventory WHERE product_id = ?',
                    [item.product_id]
                );

                const availableQty = warehouse[0]?.quantity || 0;
                if (availableQty < item.quantity) {
                    throw new Error(`Insufficient warehouse stock for product ID ${item.product_id}`);
                }
            }

            // Insert stock transfer record with optional transfer_date
            const [transferResult] = await conn.execute(
                transferDate
                    ? 'INSERT INTO stock_transfers (seller_id, notes, transfer_date) VALUES (?, ?, ?)'
                    : 'INSERT INTO stock_transfers (seller_id, notes) VALUES (?, ?)',
                transferDate
                    ? [sellerId, notes, transferDate]
                    : [sellerId, notes]
            );

            const transferId = transferResult.insertId;

            // Insert items and update inventories
            for (const item of items) {
                // Insert transfer item
                await conn.execute(
                    `INSERT INTO stock_transfer_items
                     (stock_transfer_id, product_id, quantity, seller_price)
                     VALUES (?, ?, ?, ?)`,
                    [transferId, item.product_id, item.quantity, item.seller_price]
                );

                // Deduct from warehouse
                await conn.execute(
                    `UPDATE warehouse_inventory
                     SET quantity = quantity - ?
                     WHERE product_id = ?`,
                    [item.quantity, item.product_id]
                );

                // Add to seller inventory
                await conn.execute(
                    `INSERT INTO seller_inventory (seller_id, product_id, quantity, seller_price)
                     VALUES (?, ?, ?, ?)
                     ON DUPLICATE KEY UPDATE
                        quantity = quantity + VALUES(quantity),
                        seller_price = VALUES(seller_price)`,
                    [sellerId, item.product_id, item.quantity, item.seller_price]
                );
            }

            // Log audit trail
            const transferData = {
                id: transferId,
                seller_id: sellerId,
                notes: notes,
                transfer_date: transferDate,
                items: items
            };
            await AuditLog.log('stock_transfers', transferId, 'insert', null, transferData, user);

            return transferId;
        });
    }

    static async getBySellergetAll(sellerId, limit = 50) {
        const sql = `
            SELECT st.*
            FROM stock_transfers st
            WHERE st.seller_id = ?
            ORDER BY st.transfer_date DESC
            LIMIT ${parseInt(limit)}
        `;
        return await query(sql, [sellerId]);
    }

    static async getRecentTransfers(days = 30, limit = 50) {
        const sql = `
            SELECT st.*, s.full_name as seller_name,
                   COUNT(sti.id) as items_count
            FROM stock_transfers st
            JOIN sellers s ON st.seller_id = s.id
            LEFT JOIN stock_transfer_items sti ON st.id = sti.stock_transfer_id
            WHERE st.transfer_date >= DATE_SUB(NOW(), INTERVAL ${parseInt(days)} DAY)
            GROUP BY st.id
            ORDER BY st.transfer_date DESC
            LIMIT ${parseInt(limit)}
        `;
        return await query(sql);
    }

    static async getLatestDate() {
        const sql = `
            SELECT DATE(transfer_date) as latest_date
            FROM stock_transfers
            ORDER BY transfer_date DESC
            LIMIT 1
        `;
        const results = await query(sql);
        return results[0]?.latest_date || null;
    }

    /**
     * O'tkazma izohini qo'shadi yoki o'zgartiradi (bo'sh matn izohni olib tashlaydi).
     * Faqat izoh o'zgaradi — tovarlar va qoldiqlarga tegilmaydi.
     */
    static async updateNotes(id, notes, user = null) {
        const AuditLog = require('./AuditLog');

        const transfers = await query('SELECT * FROM stock_transfers WHERE id = ?', [id]);
        if (!transfers[0]) {
            throw new Error('O\'tkazma topilmadi');
        }

        const oldNotes = transfers[0].notes || null;
        const newNotes = (notes === null || notes === undefined || String(notes).trim() === '')
            ? null
            : String(notes).trim();

        if (newNotes !== null && newNotes.length > 2000) {
            throw new Error('Izoh juda uzun (eng ko\'pi 2000 ta belgi)');
        }

        if (oldNotes === newNotes) {
            return { notes: newNotes, changed: false };
        }

        await query('UPDATE stock_transfers SET notes = ? WHERE id = ?', [newNotes, id]);
        await AuditLog.log('stock_transfers', id, 'update', { notes: oldNotes }, { notes: newNotes }, user);

        return { notes: newNotes, changed: true };
    }

    /**
     * O'tkazmadagi tovar sonini o'zgartiradi (qaytarish ham shu yerdan o'tadi).
     * Kamaysa — farq sotuvchi qoldig'idan omborga qaytadi, shuning uchun sotuvchi qo'lida
     * hozir boridan ortig'ini (sotib bo'linganini) kamaytirib bo'lmaydi. Ko'paysa — farq
     * ombordan olinib sotuvchiga beriladi. 0 — hammasi qaytarilgan, qator o'tkazmada qoladi.
     *
     * expectedQuantity — foydalanuvchi ekranida ko'rib turgan son; bu orada boshqa joydan
     * o'zgargan bo'lsa, amal rad etiladi (qaytarish ikki marta hisoblanib ketmasin).
     */
    static async updateItemQuantity(transferId, itemId, newQuantity, { expectedQuantity = null, isReturn = false } = {}, user = null) {
        const AuditLog = require('./AuditLog');

        // Bo'sh qiymat 0 deb o'qilib, hamma tovar qaytib ketmasligi uchun faqat raqamlar qabul qilinadi
        const wholeNumber = (value) => (/^\d{1,9}$/.test(String(value ?? '').trim()) ? Number(value) : null);

        const quantity = wholeNumber(newQuantity);
        if (quantity === null) {
            throw new Error('Miqdor 0 yoki undan katta butun son bo\'lishi kerak');
        }

        const result = await transaction(async (conn) => {
            const [transfers] = await conn.execute(
                'SELECT id, seller_id FROM stock_transfers WHERE id = ? FOR UPDATE',
                [transferId]
            );
            if (!transfers[0]) {
                throw new Error('O\'tkazma topilmadi');
            }
            const sellerId = transfers[0].seller_id;

            const [items] = await conn.execute(
                'SELECT * FROM stock_transfer_items WHERE id = ? AND stock_transfer_id = ? FOR UPDATE',
                [itemId, transferId]
            );
            if (!items[0]) {
                throw new Error('O\'tkazmadagi mahsulot topilmadi');
            }
            const item = items[0];
            const oldQuantity = parseInt(item.quantity);

            // Qulflash tartibi create() va qabul qilishdagidek: mahsulot, ombor, keyin sotuvchi
            const [products] = await conn.execute(
                'SELECT name, is_deleted FROM products WHERE id = ? LOCK IN SHARE MODE',
                [item.product_id]
            );
            const productName = products[0].name;

            if (expectedQuantity !== null && expectedQuantity !== undefined && wholeNumber(expectedQuantity) !== oldQuantity) {
                throw new Error(`«${productName}» soni bu orada o'zgargan (hozir ${oldQuantity} ta). Sahifani yangilab, qaytadan urinib ko'ring`);
            }

            const quantityDiff = quantity - oldQuantity;
            if (quantityDiff === 0) {
                throw new Error('Yangi miqdor eski miqdor bilan bir xil');
            }
            if (isReturn && quantityDiff > 0) {
                throw new Error('Qaytarishda miqdor ko\'paymaydi');
            }

            const [warehouse] = await conn.execute(
                'SELECT quantity FROM warehouse_inventory WHERE product_id = ? FOR UPDATE',
                [item.product_id]
            );
            const [sellerInv] = await conn.execute(
                'SELECT quantity FROM seller_inventory WHERE seller_id = ? AND product_id = ? FOR UPDATE',
                [sellerId, item.product_id]
            );
            const warehouseStock = warehouse[0] ? parseInt(warehouse[0].quantity) || 0 : 0;
            const sellerStock = sellerInv[0] ? parseInt(sellerInv[0].quantity) || 0 : 0;

            if (quantityDiff > 0) {
                if (products[0].is_deleted) {
                    throw new Error(`«${productName}» mahsulotlar ro'yxatidan o'chirilgan, uni ko'paytirib bo'lmaydi`);
                }
                if (warehouseStock < quantityDiff) {
                    throw new Error(`«${productName}»: omborda faqat ${warehouseStock} ta bor, yana ${quantityDiff} ta o'tkazib bo'lmaydi`);
                }
            } else if (sellerStock < -quantityDiff) {
                throw new Error(`«${productName}»: sotuvchida faqat ${sellerStock} ta qolgan, ${-quantityDiff} ta qaytarib bo'lmaydi`);
            }

            await conn.execute(
                'UPDATE stock_transfer_items SET quantity = ? WHERE id = ?',
                [quantity, item.id]
            );

            await conn.execute(
                `INSERT INTO warehouse_inventory (product_id, quantity)
                 VALUES (?, ?)
                 ON DUPLICATE KEY UPDATE quantity = ?`,
                [item.product_id, warehouseStock - quantityDiff, warehouseStock - quantityDiff]
            );

            // Sotuvchi narxiga tegilmaydi: keyingi o'tkazmada yangilangan bo'lishi mumkin
            await conn.execute(
                `INSERT INTO seller_inventory (seller_id, product_id, quantity, seller_price)
                 VALUES (?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE quantity = ?`,
                [sellerId, item.product_id, sellerStock + quantityDiff, item.seller_price, sellerStock + quantityDiff]
            );

            return {
                productId: item.product_id,
                productName,
                sellerId,
                oldQuantity,
                newQuantity: quantity,
                quantityDiff,
                sellerStock: sellerStock + quantityDiff,
                warehouseStock: warehouseStock - quantityDiff
            };
        });

        const snapshot = (itemQuantity) => ({
            item_id: parseInt(itemId),
            product_id: result.productId,
            product_name: result.productName,
            seller_id: result.sellerId,
            quantity: itemQuantity
        });
        await AuditLog.log(
            'stock_transfers', transferId, 'update',
            snapshot(result.oldQuantity), { ...snapshot(result.newQuantity), is_return: isReturn }, user
        );

        return result;
    }

    // O'tkazmani o'chirish: hamma tovar sotuvchidan omborga qaytadi.
    // Sotuvchida bitta tovar bo'lsa ham yetmasa (sotilgan bo'lsa), hech narsa o'zgarmaydi:
    // aks holda sotilgan tovar omborda qayta paydo bo'lardi.
    static async delete(id, user = null) {
        const AuditLog = require('./AuditLog');

        const deleted = await transaction(async (conn) => {
            // Locked: item quantities can be edited meanwhile
            const [transfers] = await conn.execute(
                'SELECT * FROM stock_transfers WHERE id = ? FOR UPDATE',
                [id]
            );
            if (!transfers[0]) {
                throw new Error('O\'tkazma topilmadi');
            }
            const transfer = transfers[0];

            const [items] = await conn.execute(
                'SELECT * FROM stock_transfer_items WHERE stock_transfer_id = ? FOR UPDATE',
                [id]
            );

            // Bitta mahsulot bir necha qatorda bo'lishi mumkin; to'liq qaytarilgan (0) qatorlar qoldiqqa ta'sir qilmaydi
            const totals = new Map();
            for (const item of items) {
                const quantity = parseInt(item.quantity) || 0;
                if (quantity > 0) {
                    totals.set(item.product_id, (totals.get(item.product_id) || 0) + quantity);
                }
            }

            const shortages = [];
            for (const productId of [...totals.keys()].sort((a, b) => a - b)) {
                const quantity = totals.get(productId);

                // Qulflash tartibi updateItemQuantity() dagidek: mahsulot, ombor, keyin sotuvchi
                const [products] = await conn.execute(
                    'SELECT name FROM products WHERE id = ? LOCK IN SHARE MODE',
                    [productId]
                );
                await conn.execute(
                    `INSERT INTO warehouse_inventory (product_id, quantity)
                     VALUES (?, ?)
                     ON DUPLICATE KEY UPDATE quantity = quantity + ?`,
                    [productId, quantity, quantity]
                );
                const [sellerInv] = await conn.execute(
                    'SELECT quantity FROM seller_inventory WHERE seller_id = ? AND product_id = ? FOR UPDATE',
                    [transfer.seller_id, productId]
                );
                const sellerStock = sellerInv[0] ? parseInt(sellerInv[0].quantity) || 0 : 0;

                if (sellerStock < quantity) {
                    shortages.push(`«${products[0].name}» (o'tkazilgan ${quantity} ta, sotuvchida ${sellerStock} ta)`);
                    continue;
                }
                await conn.execute(
                    'UPDATE seller_inventory SET quantity = quantity - ? WHERE seller_id = ? AND product_id = ?',
                    [quantity, transfer.seller_id, productId]
                );
            }

            // Xato butun tranzaksiyani bekor qiladi, yuqoridagi o'zgarishlar saqlanmaydi
            if (shortages.length > 0) {
                const shown = shortages.slice(0, 5).join(', ');
                const rest = shortages.length > 5 ? ` va yana ${shortages.length - 5} xil tovar` : '';
                throw new Error(`O'tkazmani o'chirib bo'lmaydi, sotuvchida tovar yetmaydi: ${shown}${rest}. Qolgan tovarni «Qaytarish» tugmasi bilan omborga qaytaring`);
            }

            // Delete transfer (items will be deleted by CASCADE)
            await conn.execute('DELETE FROM stock_transfers WHERE id = ?', [id]);

            return { ...transfer, items };
        });

        await AuditLog.log('stock_transfers', id, 'delete', deleted, null, user);

        return true;
    }
}

module.exports = StockTransfer;
