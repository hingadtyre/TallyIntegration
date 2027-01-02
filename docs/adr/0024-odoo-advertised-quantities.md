# Let sellers choose advertised quantities on Odoo

[ADR 0001](0001-shared-stock-flipkart-tyres.md) restricted advertising options to Flipkart because its cart assumptions do not carry over to other marketplaces. Sellers also want to display these quantities on Odoo, where the website quantity field cannot limit checkout. Offer the same two independent options per listing on quantity-enabled shops, with both off for new and existing mappings.

Apply the rules only to the displayed quantity after reservations, keep-back and conversion to complete sets. Visibility, deductions and shared stock continue to use actual availability. A minimum of five cannot trigger **Advertise 100**.
