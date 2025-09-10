import dotenv from 'dotenv';
dotenv.config();

import type { IPendingTransaction } from '@flashbots/mev-share-client';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const MevShareCjs = require('@flashbots/mev-share-client');
const MevShareClient = (MevShareCjs?.default ?? MevShareCjs) as typeof import('@flashbots/mev-share-client').default;
import { Contract, JsonRpcProvider, Wallet, ZeroAddress } from 'ethers';

// NOTE: Replace these ABIs with the full interfaces you intend to use.
// For a quick start, the minimal methods used by this example are included.
const UNISWAP_V2_ABI = [
	// getAmountsOut(uint amountIn, address[] memory path) external view returns (uint[] memory amounts);
	"function getAmountsOut(uint256 amountIn, address[] calldata path) external view returns (uint256[] memory amounts)",
	// swapExactTokensForTokens(uint amountIn, uint amountOutMin, address[] calldata path, address to, uint deadline)
	"function swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin, address[] calldata path, address to, uint256 deadline) external returns (uint256[] memory amounts)"
];

const UNISWAP_FACTORY_ABI = [
	// getPair(address tokenA, address tokenB) external view returns (address pair);
	"function getPair(address tokenA, address tokenB) external view returns (address pair)"
];

const ERC20_ABI = [
	"function approve(address spender, uint256 amount) external returns (bool)",
	"function allowance(address owner, address spender) external view returns (uint256)",
	"function decimals() external view returns (uint8)",
	"function balanceOf(address account) external view returns (uint256)"
];

// 1) Env and clients
const RPC_URL = process.env.RPC_URL || 'http://127.0.0.1:8545';
const EXECUTOR_KEY = process.env.EXECUTOR_KEY || Wallet.createRandom().privateKey;
const FB_REPUTATION_PRIVATE_KEY = process.env.FB_REPUTATION_KEY || Wallet.createRandom().privateKey;

const provider = new JsonRpcProvider(RPC_URL);
const executorWallet = new Wallet(EXECUTOR_KEY, provider);
const authSigner = new Wallet(FB_REPUTATION_PRIVATE_KEY, provider);

// Choose mainnet or testnet
// const mevshare = MevShareClient.useEthereumGoerli(authSigner as any);
const mevshare = MevShareClient.useEthereumMainnet(authSigner as any);

// 2) Contracts and constants (Uniswap V2 mainnet addresses)
const UNISWAP_V2_ROUTER = '0x7a250d5630b4cf539739df2c5dacb4c659f2488d';
const UNISWAP_V2_FACTORY = '0x5C69bEe701ef814a2B6a3EDD4B1652CB9cc5aA6f';

const uniswapRouter = new Contract(UNISWAP_V2_ROUTER, UNISWAP_V2_ABI, executorWallet);
const uniswapFactory = new Contract(UNISWAP_V2_FACTORY, UNISWAP_FACTORY_ABI, provider);

// 3) Strategy parameters (WETH -> DAI example)
const WETH = '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2';
const DAI  = '0x6B175474E89094C44Da98b954EedeAC495271d0F';

const SELL_TOKEN_ADDRESS = WETH;
const BUY_TOKEN_ADDRESS = DAI;

const SELL_TOKEN_AMOUNT = 100000000n; // 0.1 gwei WETH, example small amount
const PRICE_TARGET_DAI_PER_WETH = 1800n; // execute when >= this price
const BUY_TOKEN_AMOUNT_CUTOFF = SELL_TOKEN_AMOUNT * PRICE_TARGET_DAI_PER_WETH;

// Backrun economic/fee settings
const DISCOUNT_IN_BPS = 40n;     // extra minimum improvement we expect
const BLOCKS_TO_TRY = 24;        // resubmit window
const TX_GAS_LIMIT = 400000;
const MAX_GAS_PRICE = 20n;       // gwei
const MAX_PRIORITY_FEE = 5n;     // gwei
const GWEI = 10n ** 9n;

// 4) Helpers
async function getPairAddress(tokenA: string, tokenB: string): Promise<string> {
	const pair: string = await uniswapFactory.getPair(tokenA, tokenB);
	return pair === ZeroAddress ? ZeroAddress : pair;
}

async function ensureAllowance(owner: Wallet, token: string, spender: string, requiredAmount: bigint) {
	console.log('Ensuring allowance for', token, spender, requiredAmount);
	const erc20 = new Contract(token, ERC20_ABI, owner);
	const current: bigint = await erc20.allowance(await owner.getAddress(), spender);
	if (current >= requiredAmount) return;

	const tx = await erc20.approve(spender, requiredAmount, { gasLimit: 60000 });
	await tx.wait();
}

async function quoteMinOutForDiscount(sellTokenAmount: bigint, path: string[]): Promise<bigint> {
	const amountsOut: bigint[] = await uniswapRouter.getAmountsOut(sellTokenAmount, path);
	const rawOut = amountsOut[amountsOut.length - 1];
	const discounted = (rawOut * (10000n + DISCOUNT_IN_BPS)) / 10000n;
	return discounted;
}

function isRelevantSwap(tx: IPendingTransaction): boolean {
	if (!tx.to || tx.to.toLowerCase() !== UNISWAP_V2_ROUTER.toLowerCase()) return false;
	return true;
}

async function buildBackrunTxAndBundle(observed: IPendingTransaction) {
	const path = [SELL_TOKEN_ADDRESS, BUY_TOKEN_ADDRESS];
	const minOut = await quoteMinOutForDiscount(SELL_TOKEN_AMOUNT, path);
	// await ensureAllowance(executorWallet, SELL_TOKEN_ADDRESS, UNISWAP_V2_ROUTER, SELL_TOKEN_AMOUNT);

	const deadline = Math.floor(Date.now() / 1000) + 60 * 3; // 3 minutes
	const swapFn = (uniswapRouter as any).getFunction('swapExactTokensForTokens');
	const swapTx = await swapFn.populateTransaction(
		SELL_TOKEN_AMOUNT,
		minOut,
		path,
		await executorWallet.getAddress(),
		deadline
	);

	const maxFeePerGas = (MAX_GAS_PRICE + 0n) * GWEI;
	const maxPriorityFeePerGas = MAX_PRIORITY_FEE * GWEI;

	const tx = {
		...swapTx,
		gasLimit: TX_GAS_LIMIT,
		maxFeePerGas,
		maxPriorityFeePerGas
	};
	// console.log('Tx:', tx);

	const currentBlock = await provider.getBlockNumber();
	const bundleBody = {
		version: 'v0',
		inclusion: {
			block: currentBlock + 1,
			maxBlock: currentBlock + 1 + BLOCKS_TO_TRY
		},
		body: [
			{ hash: observed.hash },
			{ tx }
		]
	} as any;

	return bundleBody;
}

async function main() {
	console.log('Executor:', await executorWallet.getAddress());
	console.log('Auth (reputation) signer:', await authSigner.getAddress());
	console.log('RPC:', RPC_URL);

	const pair = await getPairAddress(SELL_TOKEN_ADDRESS, BUY_TOKEN_ADDRESS);
	if (pair === ZeroAddress) {
		throw new Error('Token pair not found on Uniswap V2');
	}
	console.log('Pair address:', pair);

	(mevshare as any).on('transaction', async (tx: IPendingTransaction) => {
		try {
			console.log('Transaction:', tx.hash);
			if (!isRelevantSwap(tx)) return;
			const bundle = await buildBackrunTxAndBundle(tx);
			console.log('Bundle:', bundle);
			return;
			const res = await (mevshare as any).sendBundle(bundle);
			console.log('Bundle sent. ref:', (res as any)?.bundleHash || res);
		} catch (err) {
			console.error('Handler error:', err);
		}
	});

	// Additional optional listeners
	if (typeof (mevshare as any).on === 'function') {
		(mevshare as any).on('bundle', (_e: unknown) => {});
	}
}

main().catch((e) => {
	console.error(e);
	process.exit(1);
});
