# Identify each Odoo shop by hostname within a workspace

Stockbridge reads orders from every website visible to an Odoo key, so separate connections for websites or keys on one host could reserve the same sale twice. Treat each distinct Odoo Online hostname as one seller account linked to one Tally company, and keep that account's history when its key changes. Two shops can reuse the same product and order line numbers, so identify each line within its shop before combining [shared stock reservations](0001-shared-stock-flipkart-tyres.md) for a Tally item.
