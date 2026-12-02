use anchor_lang::prelude::*;
use anchor_lang::system_program::{transfer, Transfer};

declare_id!("8KRMD6d54DJwFRJzcgMEvP8fmf2fZhv2r8JQ2zDhLP1i");

/// After delivery, the customer has this long to check the map before the provider can claim payment.
pub const REVIEW_SECONDS: i64 = 24 * 60 * 60; // 1 day

/// Escrow for ordering a crop-health (NDVI) map of a field.
///
/// 1. place_order: the customer locks the payment and the SHA-256 fingerprint of their field (GeoJSON).
/// 2. deliver:     the provider records the fingerprint of the NDVI GeoTIFF and where it can be downloaded.
/// 3. accept:      the customer checks the file matches the fingerprint and releases the payment.
///    claim:       if the customer never answers, the provider is paid after the review time.
///    refund:      if nothing was delivered before the deadline, the customer gets the money back.
#[program]
pub mod field_order {
    use super::*;

    pub fn place_order(
        ctx: Context<PlaceOrder>,
        order_id: u64,
        provider: Pubkey,
        field_hash: [u8; 32],
        price: u64,
        deadline: i64,
    ) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        require!(deadline > now, OrderError::DeadlineInPast);
        require!(price > 0, OrderError::ZeroPrice);
        require!(provider != ctx.accounts.customer.key(), OrderError::SelfOrder);

        // Lock the payment inside the order account.
        transfer(
            CpiContext::new(
                ctx.accounts.system_program.key(),
                Transfer {
                    from: ctx.accounts.customer.to_account_info(),
                    to: ctx.accounts.order.to_account_info(),
                },
            ),
            price,
        )?;

        let order = &mut ctx.accounts.order;
        order.customer = ctx.accounts.customer.key();
        order.provider = provider;
        order.order_id = order_id;
        order.field_hash = field_hash;
        order.price = price;
        order.deadline = deadline;
        order.status = OrderStatus::Open;
        order.result_hash = [0; 32];
        order.result_uri = String::new();
        order.delivered_at = 0;
        order.bump = ctx.bumps.order;
        Ok(())
    }

    pub fn deliver(ctx: Context<Deliver>, result_hash: [u8; 32], result_uri: String) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let order = &mut ctx.accounts.order;
        require!(order.status == OrderStatus::Open, OrderError::AlreadyDelivered);
        require!(now <= order.deadline, OrderError::DeadlinePassed);
        require!(result_uri.len() <= 100, OrderError::UriTooLong);

        order.status = OrderStatus::Delivered;
        order.result_hash = result_hash;
        order.result_uri = result_uri;
        order.delivered_at = now;
        Ok(())
    }

    /// `close = provider` in Accept sends everything in the order account to the provider.
    pub fn accept(ctx: Context<Accept>) -> Result<()> {
        require!(ctx.accounts.order.status == OrderStatus::Delivered, OrderError::NotDelivered);
        Ok(())
    }

    /// `close = provider` in Claim sends everything in the order account to the provider.
    pub fn claim(ctx: Context<Claim>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let order = &ctx.accounts.order;
        require!(order.status == OrderStatus::Delivered, OrderError::NotDelivered);
        require!(now > order.delivered_at + REVIEW_SECONDS, OrderError::StillInReview);
        Ok(())
    }

    /// `close = customer` in Refund sends everything in the order account back to the customer.
    pub fn refund(ctx: Context<Refund>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let order = &ctx.accounts.order;
        require!(order.status == OrderStatus::Open, OrderError::AlreadyDelivered);
        require!(now > order.deadline, OrderError::DeadlineNotReached);
        Ok(())
    }
}

// ---------- accounts each instruction needs ----------

#[derive(Accounts)]
#[instruction(order_id: u64)]
pub struct PlaceOrder<'info> {
    #[account(mut)]
    pub customer: Signer<'info>,
    #[account(
        init,
        payer = customer,
        space = 8 + Order::INIT_SPACE,
        seeds = [b"order", customer.key().as_ref(), &order_id.to_le_bytes()],
        bump
    )]
    pub order: Account<'info, Order>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Deliver<'info> {
    pub provider: Signer<'info>,
    #[account(mut, has_one = provider)]
    pub order: Account<'info, Order>,
}

#[derive(Accounts)]
pub struct Accept<'info> {
    pub customer: Signer<'info>,
    /// CHECK: only receives lamports; `has_one = provider` on the order checks it is the right account.
    #[account(mut)]
    pub provider: UncheckedAccount<'info>,
    #[account(mut, has_one = customer, has_one = provider, close = provider)]
    pub order: Account<'info, Order>,
}

#[derive(Accounts)]
pub struct Claim<'info> {
    #[account(mut)]
    pub provider: Signer<'info>,
    #[account(mut, has_one = provider, close = provider)]
    pub order: Account<'info, Order>,
}

#[derive(Accounts)]
pub struct Refund<'info> {
    #[account(mut)]
    pub customer: Signer<'info>,
    #[account(mut, has_one = customer, close = customer)]
    pub order: Account<'info, Order>,
}

// ---------- stored on-chain ----------

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, InitSpace, Debug)]
pub enum OrderStatus {
    Open,
    Delivered,
}

#[account]
#[derive(InitSpace)]
pub struct Order {
    pub customer: Pubkey,
    pub provider: Pubkey,
    pub order_id: u64,
    /// SHA-256 of the field GeoJSON the customer ordered for.
    pub field_hash: [u8; 32],
    pub price: u64,
    pub deadline: i64,
    pub status: OrderStatus,
    /// SHA-256 of the delivered NDVI GeoTIFF.
    pub result_hash: [u8; 32],
    #[max_len(100)]
    pub result_uri: String,
    pub delivered_at: i64,
    pub bump: u8,
}

#[error_code]
pub enum OrderError {
    #[msg("The deadline must be in the future")]
    DeadlineInPast,
    #[msg("The price must be more than zero")]
    ZeroPrice,
    #[msg("Customer and provider must be different accounts")]
    SelfOrder,
    #[msg("This order was already delivered")]
    AlreadyDelivered,
    #[msg("The delivery deadline has passed")]
    DeadlinePassed,
    #[msg("The download link must be 100 characters or fewer")]
    UriTooLong,
    #[msg("Nothing has been delivered yet")]
    NotDelivered,
    #[msg("The customer is still reviewing the delivery")]
    StillInReview,
    #[msg("The deadline has not passed yet")]
    DeadlineNotReached,
}
