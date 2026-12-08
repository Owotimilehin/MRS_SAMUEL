/**
 * What customers see while the website does not charge a delivery fee.
 * The fee is agreed with the customer after they order, so never show "₦0"
 * (it reads as free delivery). Used wherever a delivery row would show 0.
 */
export const DELIVERY_FEE_PENDING = "We'll contact you with your delivery fee";
export const TOTAL_JUICE_ONLY = "Total (juice only)";
