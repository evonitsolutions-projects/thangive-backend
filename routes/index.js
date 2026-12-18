import express from 'express';
import multer from 'multer';
import { brokerAndAdvisorControler, serviceController, PriceController, sectorController, stocksCotrollers, stocksGetController, transactionController, userController, wishlistController,faqController,blogController, partnerController, refundController, dashboardController, shareTransferDashboardController, partnerDashboardController, accountsDashboardController, reportsController, partnerReportsController, panVerificationController, bankVerificationController, cmrVerificationController, cmrDetailsController, thangivBrokerController, rmTargetController, vendorController, stockInventoryController, vendorPurchaseController, stockReportsController, adminDashboardController } from '../controllers/index.js';
import imageUpload from '../helper/imageUpload.js';
import auth from '../middlewares/auth.js';


const forms = multer().array();
const forms1 = multer().any();


const router = express.Router();

// User API
router.post('/userRegister', forms, userController.addUpdateUserProfile);
router.post('/userProfile', auth, imageUpload, userController.addUpdateUserProfile);
router.post('/rmCreateUpdateUser', auth, imageUpload,userController.rmCreateUpdateUser);
router.get('/userList', auth, userController.getUserList);
router.get('/RMuserList', auth, userController.RMuserList);
router.get('/employeeList', auth, userController.getEmplyees);
router.post('/userDocument', auth, imageUpload, userController.addUpdateUserDocument);
router.post('/userBankDetails', auth, imageUpload, userController.addUpdateUserBankDetails);
router.post('/userCMRDetails', auth, imageUpload, userController.addUpdateUserCMRDetails);
router.get('/RMList', auth, userController.getRMList);
router.post('/assignToRM', auth, forms, userController.assignToRM);
router.post('/contact',forms, userController.addContact);
router.get('/fetchContactedQuery',auth, userController.fetchContactedQuery);


router.post('/login', forms, serviceController.login);
router.post('/forgotPassword', forms, serviceController.forgotPassword);
router.post('/resendOTP', forms, serviceController.forgotPassword);
router.post('/changePassword', forms, serviceController.changePassword);
router.get('/logHistory', auth, serviceController.getLogHistory);
router.post('/otpVerification', forms, serviceController.verifyOtp);
router.post('/logout', auth, serviceController.logout);

// Wishlist API 
router.post('/wishlist', auth, forms, wishlistController.addUpdateWishlist);
router.post('/addStockToWishlist', auth, forms, wishlistController.addStockToWishlist);
router.post('/removeStockFromWishlist', auth, forms, wishlistController.removeStockFromWishlist);
router.get('/wishlist', auth, wishlistController.getWishlist);
router.get('/getWishlistStocks', auth, wishlistController.getWishlistStocks);

// Broker API
router.post('/broker', auth, forms, brokerAndAdvisorControler.addUpdateBroker);
router.get('/broker', auth, brokerAndAdvisorControler.getBroker);

// Thangiv Brokers master (Thangiv's own NSDL / CDSL accounts; separate from /broker). Admin manages; roles checked inside.
router.get('/thangivBrokers', auth, thangivBrokerController.getThangivBrokers);
router.get('/thangivBrokers/available', auth, thangivBrokerController.getAvailableThangivBrokers);
router.post('/thangivBroker', auth, imageUpload, thangivBrokerController.addUpdateThangivBroker);
// RM monthly targets (ADMIN only, migration 029)
router.get('/admin/rm-targets', auth, rmTargetController.getRmTargets);
router.post('/admin/rm-targets', auth, forms, rmTargetController.setRmTarget);
router.get('/admin/rm-targets/history', auth, rmTargetController.getRmTargetHistory);
router.get('/admin/rm-targets/log', auth, rmTargetController.getRmTargetLog);
// Vendor Master (ADMIN only, role checked in the controller; no delete route)
router.get('/vendors', auth, vendorController.getVendors);
router.post('/vendor', auth, forms, vendorController.addUpdateVendor);
router.get('/vendor-purchases', auth, vendorPurchaseController.getPurchases);
router.get('/vendor-purchases/options', auth, vendorPurchaseController.getOptions);
router.post('/vendor-purchase', auth, forms, vendorPurchaseController.savePurchase);
router.post('/vendor-purchase/confirm', auth, forms, vendorPurchaseController.confirmReceipt);
router.post('/vendor-purchase/cancel', auth, forms, vendorPurchaseController.cancelPurchase);
router.post('/vendor-purchase/reverse', auth, forms, vendorPurchaseController.reversePurchase);
// Stock inventory core (roles checked in the controller: ADMIN, availability also ST; balances change only through the ledger triggers)
router.get('/stock-inventory', auth, stockInventoryController.getInventory);
router.get('/stock-inventory/stock-options', auth, stockInventoryController.getStockOptions);
router.get('/stock-inventory/availability', auth, stockInventoryController.getAvailability);
router.get('/stock-inventory/reconcile', auth, stockInventoryController.reconcile);
router.post('/stock-inventory/opening', auth, forms, stockInventoryController.saveOpening);
router.post('/stock-inventory/adjustment', auth, forms, stockInventoryController.saveAdjustment);
// Stock Inventory Report and Stock Transaction Report (ADMIN only, read only)
router.get('/stock-reports/options', auth, stockReportsController.stockReportOptions);
router.get('/stock-reports/inventory', auth, stockReportsController.stockInventoryReport);
router.get('/stock-reports/inventory/export', auth, stockReportsController.stockInventoryExport);
router.get('/stock-reports/transactions', auth, stockReportsController.stockTransactionsReport);
router.get('/stock-reports/transactions/export', auth, stockReportsController.stockTransactionsExport);
router.post('/advisor', auth, forms, brokerAndAdvisorControler.addUpdateAdvisor);
router.get('/advisor', auth, brokerAndAdvisorControler.getAdvisor);

router.post('/buyStock', auth, forms, transactionController.addUpdateOrder);
router.post('/sellStock', auth, forms, transactionController.addUpdateOrder);
router.post('/updateOrderStatus', auth, imageUpload, transactionController.updateOrderStatus);
router.get('/holdedStockQuantity', auth, transactionController.getHoldingStockQuantity);
router.post('/verifyOrder', auth,forms, transactionController.verifyOrder);

router.get('/getOverview', auth, transactionController.getOverview);
router.get('/getUnlistedOverview', auth, transactionController.getUnlistedAdvisorOverview);
router.get('/getUnlistedCount', auth, transactionController.getUnlistedCount);

// router.post('/stockTransactionUpdate', auth, forms, transactionController.addUpdateOrder);
router.post('/stockTransactionUpdate', auth, forms, transactionController.addUpdateOrder);
router.get('/stockOrderList', auth, forms, transactionController.getStockOrderList);
router.get('/stockOrderDetails', auth, transactionController.getOrderDetails);
router.get('/userHoldings', auth, transactionController.getUserHoldings);
router.get('/orderStatement', auth, transactionController.getOrderStatement);

// Payment APIS
router.post('/addPaymentDetails', auth, imageUpload, transactionController.addUpdatePayment);
router.get('/paymentDetails', auth, transactionController.getPayment);

// KYC Status APIS (Phase 9: get KYC verification status and lock status)
router.get('/getKYCStatus', auth, transactionController.getKYCStatus);
router.get('/isKYCLocked', auth, transactionController.isKYCLocked);

// Refund & Cancellation APIS (BUY orders only; role is checked inside from the users table)
router.post('/refundRequest', auth, forms, refundController.raiseRefundRequest);
router.post('/refundRequestReview', auth, forms, refundController.reviewRefundRequest);
router.post('/addRefundDetails', auth, imageUpload, refundController.addRefundDetails);
router.get('/refundRequests', auth, refundController.getRefundRequests);

// Admin Dashboard APIs: read-only, ADMIN role checked inside from the users table
router.get('/dashboard/admin/summary', auth, adminDashboardController.adminSummary);
router.get('/dashboard/admin/open-orders', auth, adminDashboardController.adminOpenOrders);
router.get('/dashboard/admin/partner-orders', auth, adminDashboardController.adminPartnerOrders);
router.get('/dashboard/admin/refunds', auth, adminDashboardController.adminRefunds);
router.get('/dashboard/admin/mark-as-sold', auth, adminDashboardController.adminMarkAsSold);
router.get('/dashboard/admin/inventory', auth, adminDashboardController.adminInventory);
router.get('/dashboard/admin/rm-targets', auth, adminDashboardController.adminRmTargets);
router.get('/dashboard/admin/partner-business', auth, adminDashboardController.adminPartnerBusiness);
router.get('/dashboard/admin/trend', auth, adminDashboardController.adminTrend);

// Dashboard APIs (RM dashboard; the RM role is checked inside from the users table)
router.get('/dashboard/rm/overview', auth, dashboardController.rmOverview);
router.get('/dashboard/rm/contest', auth, dashboardController.rmContest);
router.get('/dashboard/rm/running-orders', auth, dashboardController.rmRunningOrders);
router.get('/dashboard/rm/mark-as-sold-orders', auth, dashboardController.rmMarkAsSoldOrders);
router.get('/dashboard/rm/partner-orders', auth, dashboardController.rmPartnerOrders);
router.get('/dashboard/rm/orders-summary', auth, dashboardController.rmOrdersSummary);
router.get('/dashboard/rm/month-on-month', auth, dashboardController.rmMonthOnMonth);
router.get('/dashboard/rm/kyc-verification', auth, dashboardController.rmKycVerification);
router.get('/dashboard/rm/month-refunds', auth, dashboardController.rmMonthRefunds);

// Dashboard APIs (AM Accounts dashboard; the AM role is checked inside from the users table)
// Partner dashboard APIs: read-only, PARTNER role checked inside, always limited to the caller's own data
router.get('/dashboard/partner/summary', auth, partnerDashboardController.partnerSummary);
router.get('/dashboard/partner/monthly-commission', auth, partnerDashboardController.partnerMonthlyCommission);
router.get('/dashboard/partner/orders', auth, partnerDashboardController.partnerOrders);
router.get('/dashboard/partner/payouts', auth, partnerDashboardController.partnerPayouts);
router.get('/dashboard/partner/dealer-prices', auth, partnerDashboardController.partnerDealerPrices);

// ST (Share Transfer) dashboard APIs: read-only, ST role checked inside from the users table
router.get('/dashboard/st/summary', auth, shareTransferDashboardController.stSummary);
router.get('/dashboard/st/attention', auth, shareTransferDashboardController.stAttention);
router.get('/dashboard/st/stats', auth, shareTransferDashboardController.stStats);
router.get('/dashboard/st/queue', auth, shareTransferDashboardController.stQueue);
router.get('/dashboard/accounts/summary', auth, accountsDashboardController.accountsSummary);
router.get('/dashboard/accounts/monthly-chart', auth, accountsDashboardController.accountsMonthlyChart);
router.get('/dashboard/accounts/pending-refunds', auth, accountsDashboardController.accountsPendingRefunds);
router.get('/dashboard/accounts/partner-payouts', auth, accountsDashboardController.accountsPartnerPayouts);
router.get('/dashboard/accounts/recent-transactions', auth, accountsDashboardController.accountsRecentTransactions);
router.get('/dashboard/accounts/export', auth, accountsDashboardController.accountsExport);

// Main Reports (RM, AM, ST; role and data scope are checked inside from the users table)
router.get('/reports/options', auth, reportsController.reportOptions);
router.get('/reports/orders', auth, reportsController.ordersReport);
router.get('/reports/orders/export', auth, reportsController.ordersExport);
router.get('/reports/payments', auth, reportsController.paymentsReport);
router.get('/reports/payments/export', auth, reportsController.paymentsExport);
router.get('/reports/refunds', auth, reportsController.refundsReport);
router.get('/reports/refunds/export', auth, reportsController.refundsExport);
router.get('/reports/refund-transactions', auth, reportsController.refundTransactionsReport);
router.get('/reports/refund-transactions/export', auth, reportsController.refundTransactionsExport);
router.get('/reports/partners', auth, reportsController.partnersReport);
router.get('/reports/partners/export', auth, reportsController.partnersExport);
router.get('/reports/commissions', auth, reportsController.commissionsReport);
router.get('/reports/commissions/export', auth, reportsController.commissionsExport);
router.get('/reports/share-debit', auth, reportsController.shareDebitReport);
router.get('/reports/share-debit/export', auth, reportsController.shareDebitExport);
router.get('/reports/prospects', auth, reportsController.prospectsReport);
router.get('/reports/prospects/export', auth, reportsController.prospectsExport);
router.get('/reports/performance', auth, reportsController.performanceReport);
router.get('/reports/performance/export', auth, reportsController.performanceExport);
router.get('/reports/financial', auth, reportsController.financialReport);
router.get('/reports/financial/export', auth, reportsController.financialExport);
router.get('/reports/other-orders', auth, reportsController.otherOrdersReport);
router.get('/reports/other-orders/export', auth, reportsController.otherOrdersExport);
router.get('/partner-reports/orders', auth, partnerReportsController.ordersReport);
router.get('/partner-reports/orders/export', auth, partnerReportsController.ordersExport);
router.get('/partner-reports/commissions', auth, partnerReportsController.commissionsReport);
router.get('/partner-reports/commissions/export', auth, partnerReportsController.commissionsExport);
router.get('/partner-reports/payouts', auth, partnerReportsController.payoutsReport);
router.get('/partner-reports/payouts/export', auth, partnerReportsController.payoutsExport);
router.get('/partner-reports/prospects', auth, partnerReportsController.prospectsReport);
router.get('/partner-reports/prospects/export', auth, partnerReportsController.prospectsExport);
router.get('/partner-reports/converted-clients', auth, partnerReportsController.convertedClientsReport);
router.get('/partner-reports/converted-clients/export', auth, partnerReportsController.convertedClientsExport);
router.get('/partner-reports/monthly-summary', auth, partnerReportsController.monthlySummaryReport);
router.get('/partner-reports/monthly-summary/export', auth, partnerReportsController.monthlySummaryExport);


// Stock Details API
router.get('/getCompanyLogos', stocksCotrollers.getCompanyLogos);
router.post('/stockDetails', imageUpload, stocksCotrollers.addUpdateStockDetails);
router.post('/stockPrice', forms, PriceController.addUpdateStockPrice);
router.post('/stockDiscription', forms, stocksCotrollers.addUpdateStockDescription);
router.post('/clientPortfolioHeading', forms, stocksCotrollers.addUpdateClientPortfolioHeading);
router.post('/clientPortfolioData', forms, stocksCotrollers.addUpdateClientPortfolioData);
router.post('/AnnualReport', imageUpload, stocksCotrollers.addUpdateAnnualReport);
router.post('/devident', forms, stocksCotrollers.addUpdateDividend);
router.post('/companyPortfolio', imageUpload, stocksCotrollers.addUpdatePortfolio);
// router.get('/stockDetails', stocksCotrollers.getStockData);
router.get('/companyPortfolio', stocksCotrollers.getCompanyPortfolioData);
router.get('/clientPortfolioHeading', stocksCotrollers.getClientPortfolioHeading);
router.get('/clientPortfolioData', stocksCotrollers.getClientPortfolioData);

router.post('/PreStock', auth, imageUpload, stocksCotrollers.addUpdatePreStock);
router.get('/PreStock', stocksCotrollers.getPreStocks);

router.post('/shareHolding', forms, stocksCotrollers.addUpdateShareHolding);
router.get('/shareHolding', stocksCotrollers.getShareHolding);
router.get('/orderDetails', transactionController.getOrderDetails);

router.get('/sectors', sectorController.getSectorData);
router.post('/sectorscreate', sectorController.createSectors);
router.post('/sectorsupdate', sectorController.updateSector);
router.get('/industrys', sectorController.getIndustryData);
router.post('/industrycreate', sectorController.createIndustry);
router.post('/industryupdate', sectorController.updateIndistry);
router.get('/subIndustries', sectorController.getSubindustryData);
router.post('/subIndustries', sectorController.createSubindustry);
router.post('/updateSubindustriess', sectorController.updatesubinditries);
// router.get('/getStockDetailson', sectorController.getStockDetailsonly)
router.get("/stockDetailsByID/:id", sectorController.getStockDetailsById);
router.get("/devident/:id", sectorController.getDivident);
router.delete('/devident/:id', sectorController.deleteDividend);
router.get("/AnnualReport/:id", sectorController.getAnualReport);
router.post("/dailyPriceExcelUpdate", forms1, PriceController.updatePriceExcel);

router.get("/cashflowTemplates", PriceController.getCashFlowTemplates);
router.post("/CashflowValues", forms, PriceController.addUpdateCashFlowValues);
router.get("/CashflowValues", PriceController.getCashFlowValues);
router.post("/balanceSheetTemplate", forms, PriceController.addUpdateBalanceSheetTemplates);
router.get("/balanceSheetTemplate", PriceController.getBalanceSheetTemplates);
router.post("/balanceSheetValues", forms, PriceController.addUpdateBalanceSheetValues);
router.get("/balanceSheetValues", PriceController.getBalanceSheetValues);
router.post("/PLTemplate", forms, PriceController.addUpdatePLTemplates);
router.get("/PLTemplate", PriceController.getPLTemplates);
router.post("/PLSheetValues", forms, PriceController.addUpdatePLValues);
router.get("/PLSheetValues", PriceController.getPLSheetValues);
router.post("/FRTemplate", forms, PriceController.addupdateFRTemplate);
router.get("/FRTemplate", PriceController.getFRTemplates);
router.post("/FRSheetValues", forms, PriceController.addUpdateFRValues);
router.get("/FRSheetValues", PriceController.getFRSheetValues);
router.get("/stockDetailsByIDPeer/:id", PriceController.stockDetailsByIDPeer);
router.get("/peerComparison", PriceController.getPeerComparison);
router.post("/peerComparison", forms, PriceController.AddPeerComparison);
router.get("/deletePeer", PriceController.getDeletePeer);


// Stock Fetch APIS
router.get('/getStockData', stocksGetController.getStockData)
router.get('/getStockCount', stocksGetController.getStockCounts)
router.get("/searchStocks", stocksGetController.getSearchStock);
router.get('/getWatchlist', stocksGetController.getWatchlist)


// Chart Data APIS
router.post("/chartBulkUpload", forms1, PriceController.chartBulkUpload)
router.post("/chartSingleUpload", forms1, PriceController.chartSingleUpload)
router.get("/stockPriceChart", PriceController.getStockPriceChartData);
router.get("/getStockLatestPrice", PriceController.getStockLatestPrice);

// FAQ APIS
router.post('/faq', auth, forms, faqController.addUpdateFaq);
router.get('/faq', faqController.getFaq);

// Blog APIS
router.post('/blog', auth, imageUpload, blogController.addUpdateBlog);
router.post('/draftUndraftBlog', auth,blogController.draftUndraftBlog);
router.get('/blog', blogController.getBlog);
router.post('/Keyword', auth,forms, blogController.addUpdateKeyword);
router.get('/Keyword', blogController.getKeywords);
router.get('/relatedBloags', blogController.RelatedBlog);
router.post('/blogBanner', auth, imageUpload, blogController.addBlogBanner);
router.get('/blogBanner', blogController.getLatestBlogBanner);
router.post("/addBlogView", blogController.addBlogView);

//Partner APIS
router.get('/Partners', auth, partnerController.getPartners);
router.get('/getPartnerBanks', auth, partnerController.getPartnerBanks);
router.post('/partnerProfileUpdate', auth, imageUpload, partnerController.updatePartnerProfile);
router.post('/PartnerProfileCreateUpdate', auth, imageUpload, partnerController.PartnerProfileCreateUpdate);
router.get('/PartnersFinancialInfo', auth, partnerController.getPartnersFinancialInfo);
router.post('/partnerFinancialInformation', auth,imageUpload, partnerController.updatePartnerFinancialInformation);
router.post('/updatePartnerBankInformation', auth,imageUpload, partnerController.updatePartnerBankInformation);
router.post('/updatePartnerProspectInformation', auth,imageUpload, partnerController.updatePartnerProspectInformation);
router.get('/getPartnerProspects',auth, partnerController.getPartnerProspects);
router.get('/getPartnerProspectsIndividual',auth, partnerController.getPartnerProspectsIndividual);
router.post('/createPartnerOrder', auth, forms, partnerController.createPartnerOrder);
router.get('/getPartnerOrders', auth, partnerController.getPartnerOrders);
router.post('/OrderCommissionAdd', auth, imageUpload, partnerController.addPartnerCommission);
router.get('/getOrderCommissionPartner', auth, partnerController.getOrderCommissionPartner);
router.get('/CountPartnerLeadAndProspects', auth, partnerController.CountPartnerLeadAndProspects);
router.post('/updatePartnerKycStatus', auth, forms, partnerController.updatePartnerKycStatus);
router.post('/updateFranchiseAgreement', auth,imageUpload, partnerController.updateFranchiseAgreement);
router.post('/createPartnerAdmin', auth, imageUpload, partnerController.createPartnerAdmin);
router.post('/verifyPartnerBank', auth, forms, partnerController.verifyPartnerBank);
router.post('/PartnerKycUpdate', auth, imageUpload, partnerController.PartnerKycUpdate);

// PAN Verification (Phase 5) — AM verifies/rejects customer PANs
router.post('/verifyPAN', auth, forms1, panVerificationController.verifyPAN);
router.get('/getPANVerificationStatus', auth, panVerificationController.getPANVerificationStatus);
router.get('/getPANVerificationHistory', auth, panVerificationController.getPANVerificationHistory);

// Bank Account Verification (Phase 6) — AM verifies/rejects customer bank accounts
router.post('/verifyBank', auth, forms1, bankVerificationController.verifyBank);
router.get('/getBankVerificationStatus', auth, bankVerificationController.getBankVerificationStatus);
router.get('/getBankVerificationHistory', auth, bankVerificationController.getBankVerificationHistory);

// Bank Account Soft Delete (Phase 7) — RM deletes their client's inactive bank accounts
router.post('/deleteBank', auth, forms, bankVerificationController.deleteBank);
router.get('/kycRecordPermissions', auth, bankVerificationController.getRecordPermissions);

// CMR (Demat) Account Verification (Phase 3) — ST verifies/rejects customer CMR accounts
router.post('/verifyCMR', auth, forms1, cmrVerificationController.verifyCMR);
router.get('/getCMRVerificationStatus', auth, cmrVerificationController.getCMRVerificationStatus);
router.get('/getCMRVerificationHistory', auth, cmrVerificationController.getCMRVerificationHistory);

// CMR Account Soft Delete (Phase 5) — RM deletes their client's inactive CMR accounts
router.post('/deleteCMR', auth, forms, cmrVerificationController.deleteCMR);

// CMR Details Modal (Phase 8) — ST views CMR status and details for share transfer
router.get('/cmrDetails', auth, cmrDetailsController.getCMRDetails);

export default router;