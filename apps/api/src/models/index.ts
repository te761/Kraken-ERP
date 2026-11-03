import { registerModels } from '../core/registry';
import { companyModel, roleModel, sequenceModel, userModel } from './base';
import { partnerBankModel, partnerModel } from './contacts';
import { departmentModel, employeeModel } from './hr';
import { productCategoryModel, productModel, uomModel } from './products';
import { projectModel, taskModel, taskStageModel } from './projects';
import { assignmentModel } from './planning';
import { vehicleModel } from './fleet';
import { workReportLineModel, workReportModel } from './fieldservice';

/** Reihenfolge = Reihenfolge im Menü. Neue Module hier eintragen. */
export function registerAllModels() {
  registerModels([
    partnerModel,
    partnerBankModel,
    projectModel,
    taskModel,
    taskStageModel,
    assignmentModel,
    workReportModel,
    workReportLineModel,
    employeeModel,
    departmentModel,
    productModel,
    productCategoryModel,
    uomModel,
    vehicleModel,
    companyModel,
    userModel,
    roleModel,
    sequenceModel,
  ]);
}
