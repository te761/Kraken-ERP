import { registerModels } from '../core/registry';
import { apiAccessModel, calendarFeedModel, companyModel, roleModel, sequenceModel, userModel } from './base';
import { partnerBankModel, partnerModel } from './contacts';
import { departmentModel, employeeModel } from './hr';
import { productCategoryModel, productModel, uomModel } from './products';
import { projectModel, taskModel, taskStageModel } from './projects';
import { assignmentModel } from './planning';
import { maintenanceTagModel, vehicleAccidentModel, vehicleCardModel, vehicleContractModel, vehicleContractTypeModel, vehicleFuelingModel, vehicleMaintenanceModel, vehicleModel, vehicleOdometerModel, vehicleServicePlanModel } from './fleet';
import { cableCutModel, cablePieceModel, stockInventoryLineModel, stockInventoryModel, stockLocationModel, stockMoveModel, stockQuantModel } from './stock';
import { materialRequestLineModel, materialRequestModel, purchaseOrderLineModel, purchaseOrderModel } from './purchase';
import { stockReorderRuleModel } from './reorder';
import { datanormImportModel, supplierDiscountModel, supplierItemModel } from './supplier';
import { inboxMessageModel, vendorBillLineModel, vendorBillModel, vendorBillPaymentModel } from './vendorbills';
import { attendanceDayModel, attendanceModel } from './attendance';
import { expenseAdvanceModel, expenseCountryModel, expenseModel, expenseRateModel, expenseTripModel } from './expense';
import { leaveAdjustmentModel, leaveModel, leaveTypeModel, vacationNoticeModel } from './leave';
import { datevPaymentExportModel } from './datev';
import { workOrderModel, workOutputModel, workQuotaModel, workTargetModel, workUnitTypeModel } from './performance';
import { overtimePayoutModel, payrollExportModel, payrollMasterExportModel, payrollSurchargeModel } from './payroll';
import { bodyPartModel, findingModel, findingStageModel, healthCheckModel, injuryModel, injuryStageModel, inspectionModel } from './safety';
import { equipmentKindModel, equipmentModel, equipmentTestModel } from './equipment';
import { driverLicenseCheckModel, driverLicenseModel } from './drivers';
import { acceptanceModel, defectModel } from './acceptance';
import { changeOrderLineModel, changeOrderModel } from './change-orders';
import { calcItemModel, calcSchemeModel } from './quote-costing';
import { permitModel } from './permits';
import { priceListItemModel, priceListModel, textSnippetModel } from './pricing';
import { workReportLineModel, workReportModel } from './fieldservice';
import { formEntryModel, formTemplateModel } from './forms';
import { bankStatementLineModel, bankStatementModel, invoicePaymentModel, mailOutboxModel } from './payments';
import { measurementSheetModel } from './sheets';
import { customFieldModel } from './customFields';
import { automationModel, automationRunModel } from './automation';
import { deviceKindModel, taxNoteModel } from './lookups';
import { serviceContractLineModel, serviceContractModel } from './contracts';
import { debitRunLineModel, debitRunModel } from './debit';
import { paymentRunLineModel, paymentRunModel } from './transfer';
import { constructionTaxReturnModel, guaranteeModel, taxExemptionModel } from './securities';
import { ticketCategoryModel, ticketModel, ticketStageModel, ticketTeamModel } from './helpdesk';
import { termModel } from './terms';
import { viewSettingModel } from './viewSettings';
import { printDocumentModel } from './printDocuments';
import { printLayoutModel } from './printLayouts';
import { customAreaModel } from './customAreas';
import { approvalRequestModel, approvalRuleModel } from './approvals';
import {
  employeeFunctionModel,
  lmsAssignmentModel,
  lmsCompletionModel,
  lmsCourseModel,
  lmsLessonModel,
  lmsQuestionModel,
  lmsRequirementModel,
  lmsSessionModel,
  lmsSessionParticipantModel,
} from './lms';
import { qmChapterModel, qmDocTypeModel, qmDocumentModel, qmDocVersionModel, qmReadReceiptModel } from './qm';
import { qmAssessmentModel, qmHazardModel, qmMeasureModel, qmProcessModel } from './qm-risk';
import { authGroupRoleModel, authProviderModel } from './sso';
import { leadLostReasonModel, leadModel, leadSourceModel, leadStageModel } from './leads';
import { businessAreaModel, deviceModel, projectTemplateModel, projectTemplateStepModel } from './areas';
import { invoiceLineModel, invoiceModel, measurementLineModel, measurementModel, saleOrderLineModel, saleOrderModel } from './billing';

/** Reihenfolge = Reihenfolge im Menü. Neue Module hier eintragen. */
export function registerAllModels() {
  registerModels([
    partnerModel,
    partnerBankModel,
    leadModel,
    leadStageModel,
    leadSourceModel,
    leadLostReasonModel,
    serviceContractModel,
  debitRunModel,
  debitRunLineModel,
  paymentRunModel,
  paymentRunLineModel,
  guaranteeModel,
  taxExemptionModel,
  constructionTaxReturnModel,
  ticketModel,
  ticketTeamModel,
  qmDocumentModel,
  qmDocVersionModel,
  qmReadReceiptModel,
  qmDocTypeModel,
  qmChapterModel,
  qmProcessModel,
  qmAssessmentModel,
  qmHazardModel,
  qmMeasureModel,
  lmsAssignmentModel,
  lmsCourseModel,
  lmsSessionModel,
  lmsCompletionModel,
  lmsRequirementModel,
  employeeFunctionModel,
  lmsLessonModel,
  lmsQuestionModel,
  lmsSessionParticipantModel,
  ticketCategoryModel,
  ticketStageModel,
    serviceContractLineModel,
    projectModel,
    taskModel,
    taskStageModel,
    deviceModel,
    assignmentModel,
    workReportModel,
    workReportLineModel,
    formEntryModel,
    saleOrderModel,
    saleOrderLineModel,
    measurementModel,
    measurementLineModel,
    invoiceModel,
    invoiceLineModel,
    priceListModel,
    priceListItemModel,
    textSnippetModel,
    invoicePaymentModel,
    bankStatementModel,
    bankStatementLineModel,
    measurementSheetModel,
    mailOutboxModel,
    employeeModel,
    departmentModel,
    productModel,
    productCategoryModel,
    uomModel,
    materialRequestModel,
    materialRequestLineModel,
    purchaseOrderModel,
    purchaseOrderLineModel,
    supplierItemModel,
    supplierDiscountModel,
    datanormImportModel,
    vendorBillModel,
    vendorBillLineModel,
    vendorBillPaymentModel,
    inboxMessageModel,
    attendanceModel,
    attendanceDayModel,
    leaveModel,
    leaveTypeModel,
    leaveAdjustmentModel,
    vacationNoticeModel,
    vehicleCardModel,
    vehicleFuelingModel,
    vehicleOdometerModel,
    vehicleServicePlanModel,
    vehicleContractModel,
    vehicleContractTypeModel,
    driverLicenseModel,
    driverLicenseCheckModel,
    acceptanceModel,
    defectModel,
    changeOrderModel,
    changeOrderLineModel,
    calcSchemeModel,
    calcItemModel,
    permitModel,
    expenseModel,
    expenseTripModel,
    expenseCountryModel,
    expenseAdvanceModel,
    expenseRateModel,
    payrollExportModel,
    datevPaymentExportModel,
    workUnitTypeModel,
    workQuotaModel,
    workTargetModel,
    workOutputModel,
    workOrderModel,
    payrollMasterExportModel,
    payrollSurchargeModel,
    overtimePayoutModel,
    stockQuantModel,
    stockMoveModel,
    cablePieceModel,
    cableCutModel,
    stockInventoryModel,
    stockInventoryLineModel,
    stockLocationModel,
    stockReorderRuleModel,
    vehicleModel,
    vehicleMaintenanceModel,
    vehicleAccidentModel,
    inspectionModel,
    findingModel,
    injuryModel,
    healthCheckModel,
    equipmentModel,
    equipmentTestModel,
    equipmentKindModel,
    companyModel,
    userModel,
    roleModel,
    sequenceModel,
    businessAreaModel,
    projectTemplateModel,
    projectTemplateStepModel,
    formTemplateModel,
    findingStageModel,
    injuryStageModel,
    bodyPartModel,
    maintenanceTagModel,
    apiAccessModel,
    calendarFeedModel,
    customFieldModel,
    automationModel,
    automationRunModel,
    termModel,
    viewSettingModel,
    printLayoutModel,
    printDocumentModel,
    customAreaModel,
    approvalRuleModel,
    approvalRequestModel,
    authProviderModel,
    authGroupRoleModel,
    deviceKindModel,
    taxNoteModel,
  ]);
}
